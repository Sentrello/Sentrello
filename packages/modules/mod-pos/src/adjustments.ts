import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, sql } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { moneyLocale } from "@sentrello/db/portal";
import {
  asFlag,
  asStoredCentsOrNothing,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import {
  apportion,
  splitCharge,
  taxAccountsOf,
} from "@sentrello/db/tax-places";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { postingAllowed } from "./books";
import { providerFor } from "./collect";
import { openDrawerFor, recordCash } from "./drawers";
import { type ModuleOnly, oneAtATime } from "./helpers";
import { firedByLine, recallFired } from "./kitchen";
import { once } from "./once";
import {
  CASH_ROUNDING_ACCOUNT,
  defaultRoundingFor,
  postRounding,
} from "./rounding";
import {
  adjustments,
  cardPayments,
  settings as posSettings,
  ticketLineModifiers,
  tickets,
} from "./schema";
import { shop } from "./shop-api";

/**
 * Correcting a sale, which is the half of a till that decides whether a
 * business can trust it.
 *
 * Four different things, and conflating them is the bug this module shipped
 * without:
 *
 * - **A void never happened.** The line is cancelled before the sale
 *   completes; no money moved, so the books hear nothing. The row exists
 *   because the *attempt* is what is worth counting — ring it up, take the
 *   cash, void it once the customer has gone is the oldest trick at a counter,
 *   and it is invisible unless voids are counted per person.
 * - **A discount is money the business chose not to take.** Contra-revenue:
 *   the full price was earned and some of it given back, and a P&L that netted
 *   the two could never answer whether the giving away was worth it.
 * - **A comp is an expense.** The business bought something for somebody.
 *   Revenue stands and a cost appears beside it, which is the only treatment
 *   that leaves "how much did we give away this month" answerable.
 * - **A refund reverses the sale.** Revenue back out, the tax back out with
 *   it, and cash out of the drawer.
 *
 * Every one of them is a row with a reason and a name against it, and every
 * one that moves money posts a balanced journal entry or throws.
 */

/** Accounts this module needs and the starter chart does not carry. */
export const POS_ACCOUNTS = {
  /**
   * What was handed over for nothing.
   *
   * An expense rather than a hole in revenue, because that is what it is: a
   * business that comps forty pounds of coffee a month has bought forty
   * pounds of coffee for its customers, and wants to see the number. Netting
   * it off income hides it in the ordinary noise of a quiet week.
   */
  comps: { code: "6900", name: "Comps and Staff Meals", type: "expense" },
  /**
   * The difference between what was counted and what should have been there.
   *
   * It has to go somewhere. Every sale has already debited Cash for the money
   * it took, so a drawer that counts five pounds short leaves the books
   * claiming five pounds that is not in the building — for ever, and growing.
   * Posting the variance is what keeps the Cash account equal to the cash.
   */
  cashOverShort: { code: "6910", name: "Cash Over and Short", type: "expense" },
  /**
   * The cents a cash drawer cannot hold, where the smallest coin has gone.
   * Declared in `rounding.ts`, listed here so this stays the one place that
   * says what the till adds to a business's chart of accounts.
   */
  cashRounding: CASH_ROUNDING_ACCOUNT,
  /**
   * Tips taken on a card and not yet handed over.
   *
   * A liability, and the reason is the whole of why tips are not a number on a
   * sale: the customer gave the machine the bill plus something for the person
   * who served them, and the business is holding the second part for somebody
   * else. It never was income, so it must never touch one.
   *
   * 2210, beside Tax Payable at 2200 — the other thing a business collects on
   * somebody else's behalf and pays on. They belong next to each other on a
   * balance sheet and now do.
   */
  tipsPayable: { code: "2210", name: "Tips Payable", type: "liability" },
} as const;

export type PosSettings = typeof posSettings.$inferSelect;

/** What this business allows, made if nobody has said yet. */
export async function posSettingsFor(orgId: string): Promise<PosSettings> {
  const [existing] = await db
    .select()
    .from(posSettings)
    .where(eq(posSettings.organizationId, orgId))
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(posSettings)
    .values({ organizationId: orgId })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  // Two tills opening at once: the loser reads what the winner wrote.
  const [raced] = await db
    .select()
    .from(posSettings)
    .where(eq(posSettings.organizationId, orgId))
    .limit(1);
  if (!raced) throw new Error("could not resolve the till's settings");
  return raced;
}

/**
 * What has been taken off a ticket before anybody pays for it.
 *
 * Discounts and comps are kept apart all the way to the ledger because they
 * land in different places there — one reduces what was earned, the other
 * records what was bought for somebody.
 */
export async function reliefFor(
  orgId: string,
  ticketId: string,
): Promise<{ discountCents: number; compCents: number }> {
  const rows = await db
    .select({ kind: adjustments.kind, amountCents: adjustments.amountCents })
    .from(adjustments)
    .where(
      and(
        eq(adjustments.organizationId, orgId),
        eq(adjustments.ticketId, ticketId),
      ),
    );
  return {
    discountCents: rows
      .filter((r) => r.kind === "discount")
      .reduce((n, r) => n + r.amountCents, 0),
    compCents: rows
      .filter((r) => r.kind === "comp")
      .reduce((n, r) => n + r.amountCents, 0),
  };
}

/**
 * The tax a discount takes with it.
 *
 * A discount comes off the gross, so part of what was given away was tax the
 * business would otherwise have owed. Leaving Tax Payable at the full amount
 * would have the business remitting tax on money it never took — in the UK,
 * the EU and Canada that is not a rounding error, it is the rate.
 *
 * Apportioned against the order's own tax, the same way Shop apportions a
 * partial refund, so the two agree.
 */
export function taxShareOf(
  discountCents: number,
  orderTotalCents: number,
  orderTaxCents: number,
): number {
  if (discountCents <= 0 || orderTotalCents <= 0 || orderTaxCents <= 0)
    return 0;
  return Math.round((orderTaxCents * discountCents) / orderTotalCents);
}

/**
 * The two entries a discounted or comped sale posts on top of the sale itself.
 *
 * Shop has already posted the sale at the price of the goods — Cr Income, Cr
 * Tax, and on the debit side the money that changed hands plus what the till
 * gave away, in Till Discounts Clearing. These say what was not taken, and
 * clear it:
 *
 *   Discount: Dr Sales Discounts (net), Dr Tax Payable (its share),
 *             Cr Till Discounts Clearing
 *   Comp:     Dr Comps and Staff Meals, Cr Till Discounts Clearing
 *
 * Cash ends at what the customer actually handed over without a give-away ever
 * passing through it, income ends at what was earned, and both give-aways are
 * visible as their own lines in the P&L rather than as an unexplained
 * shortfall in takings.
 */
export async function postRelief(
  orgId: string,
  ticket: { id: string; number: string },
  relief: {
    discountCents: number;
    compCents: number;
    discountTaxCents: number;
  },
  opts: {
    reversing?: boolean;
    /**
     * What distinguishes this reversal from another on the same ticket.
     *
     * Needed the moment a sale can be refunded in parts: each part reverses its
     * share of the relief, and two shares of one ticket would otherwise share a
     * source key — `postJournalEntry` would see the second as already posted and
     * skip it, quietly, leaving the discount half-reversed for ever.
     *
     * A running total of what has been handed back, so it cannot repeat.
     */
    part?: number;
    /**
     * The order the sale was posted as, so the discount's tax comes off the
     * accounts that sale's tax went to — GST and PST, a state's sales tax —
     * and not the shared one, where a return would never see it come off.
     */
    orderId?: string | null;
  } = {},
): Promise<void> {
  const { discountCents, compCents, discountTaxCents } = relief;
  const back = opts.reversing === true;
  const part = opts.part === undefined ? "" : `:${opts.part}`;

  if (discountCents > 0) {
    const [given, taxPayable, cash, owed] = await Promise.all([
      ensureAccount(orgId, CORE_ACCOUNTS.salesDiscounts),
      ensureAccount(orgId, CORE_ACCOUNTS.taxPayable),
      // Not Cash: the sale put what was given away in the clearing account,
      // and this is where it meets it. Through Cash, a discount on a card sale
      // went into Cash and straight back out.
      ensureAccount(orgId, CORE_ACCOUNTS.tillRelief),
      opts.orderId
        ? taxAccountsOf(orgId, `shop-order:${opts.orderId}`)
        : Promise.resolve([]),
    ]);
    const net = discountCents - discountTaxCents;
    /*
     * The discount's tax, off the accounts the sale's tax went to.
     *
     * The receipt splits the tax that is left by rate — GST and PST of what
     * the customer actually paid — so the books take back exactly the
     * difference between the sale's split and that one, and land where the
     * receipt does to the cent. Dividing the discount's own tax in proportion
     * instead disagreed by a cent on most amounts. Where the accounts carry no
     * rate to split by, or a reversal is taking back a share, in proportion.
     */
    const byRate = owed.map((o) => ({
      taxDefinitionId: o.accountId,
      name: "",
      ratePpm: o.ratePpm ?? 0,
    }));
    // One rate split into its parts — the sale's own split reproduces — and
    // not an order carrying two different rates, which this cannot re-split.
    const named =
      owed.length > 0 &&
      owed.every((o) => o.ratePpm !== null) &&
      splitCharge(
        owed.reduce((n, o) => n + o.cents, 0),
        byRate,
      ).every((p, i) => p.cents === owed[i]?.cents);
    const parts =
      discountTaxCents <= 0
        ? []
        : owed.length === 0
          ? [discountTaxCents]
          : named && !back
            ? (() => {
                const kept = splitCharge(
                  owed.reduce((n, o) => n + o.cents, 0) - discountTaxCents,
                  byRate,
                );
                return owed.map((o, i) => o.cents - (kept[i]?.cents ?? 0));
              })()
            : apportion(
                discountTaxCents,
                owed.map((o) => o.cents),
              );
    const taxBack = parts
      .map((cents, i) => ({
        accountId: owed[i]?.accountId ?? taxPayable,
        cents,
      }))
      .filter((t) => t.cents !== 0);
    await postJournalEntry(
      orgId,
      back
        ? `Discount reversed on ticket ${ticket.number}`
        : `Discount on ticket ${ticket.number}`,
      `pos-discount${back ? "-reversed" : ""}:${ticket.id}${part}`,
      back
        ? [
            { accountId: cash, debitCents: discountCents },
            { accountId: given, creditCents: net },
            ...taxBack.map((t) => ({
              accountId: t.accountId,
              creditCents: t.cents,
            })),
          ]
        : [
            { accountId: given, debitCents: net },
            ...taxBack.map((t) => ({
              accountId: t.accountId,
              debitCents: t.cents,
            })),
            { accountId: cash, creditCents: discountCents },
          ],
    );
  }

  if (compCents > 0) {
    const [comps, cash] = await Promise.all([
      ensureAccount(orgId, POS_ACCOUNTS.comps),
      ensureAccount(orgId, CORE_ACCOUNTS.tillRelief),
    ]);
    await postJournalEntry(
      orgId,
      back
        ? `Comp reversed on ticket ${ticket.number}`
        : `Comp on ticket ${ticket.number}`,
      `pos-comp${back ? "-reversed" : ""}:${ticket.id}${part}`,
      back
        ? [
            { accountId: cash, debitCents: compCents },
            { accountId: comps, creditCents: compCents },
          ]
        : [
            { accountId: comps, debitCents: compCents },
            { accountId: cash, creditCents: compCents },
          ],
    );
  }
}

/** Whether an amount is past a ceiling. A null ceiling is no ceiling. */
function beyond(
  amountCents: number,
  baseCents: number,
  maxPct: number | null,
  maxCents: number | null,
): boolean {
  // Multiplied out rather than divided: a percentage compared in floating
  // point is a percentage that occasionally lets one extra penny through.
  if (maxPct !== null && amountCents * 100 > baseCents * maxPct) return true;
  if (maxCents !== null && amountCents > maxCents) return true;
  return false;
}

/** How a ceiling reads to the person who just hit it. */
function ceiling(maxPct: number | null, maxCents: number | null): string {
  const parts: string[] = [];
  if (maxPct !== null) parts.push(`${maxPct}%`);
  if (maxCents !== null) parts.push(`${(maxCents / 100).toFixed(2)}`);
  return parts.join(" or ") || "nothing";
}

/** The ticket and its basket, or why not. */
async function ticketWithBasket(orgId: string, ticketId: string) {
  const [ticket] = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, ticketId), eq(tickets.organizationId, orgId)))
    .limit(1);
  if (!ticket) return { error: "no such ticket", status: 404 as const };

  const checkout = ticket.checkoutToken
    ? await shop().checkoutByToken(orgId, ticket.checkoutToken)
    : null;
  const view = checkout ? await shop().viewCheckout(checkout) : null;
  return { ticket, checkout, view };
}

/** What a request said it wanted taken off, judged against what is there. */
function amountFrom(
  body: { percent?: unknown; amountCents?: unknown },
  baseCents: number,
): number | { error: string } {
  const pct = asWholeNumberOrNothing(body.percent, "percent");
  if (pct !== null) {
    if (pct <= 0 || pct > 100) return { error: "a percentage is 1 to 100" };
    return Math.round((baseCents * pct) / 100);
  }
  const amount = asStoredCentsOrNothing(body.amountCents, "amountCents");
  if (amount !== null) {
    if (amount <= 0) return { error: "how much is coming off?" };
    return amount;
  }
  return { error: "say how much, as a percentage or an amount" };
}

export function registerAdjustments(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  /**
   * Cancel something before the sale completes.
   *
   * Nothing was sold and nobody paid, so the ledger hears nothing — and the
   * row is written anyway, because a till where mistakes vanish is a till
   * where takings can be made to vanish the same way.
   *
   * The line comes off the basket rather than being marked cancelled on it:
   * the stock was never taken (Shop claims it when the order is placed, not
   * when a basket is filled), so there is nothing to put back.
   *
   * One at a time, like discount and comp below: the line count is set
   * outright from a read taken first, so ten presses of "void one" all read
   * the same line and wrote ten void records for one unit.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/void",
    requireSession(),
    requirePermission({ pos: ["void"] }),
    moduleOnly,
    (c: RouteContext) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const userId = c.get("session").user.id;
          const found = await ticketWithBasket(orgId, c.req.param("id") ?? "");
          if ("error" in found)
            return c.json({ error: found.error }, found.status);
          const { ticket, checkout, view } = found;

          if (ticket.status !== "open") {
            // Said precisely, because the two are different actions with different
            // records and a person at a counter has to know which one they want.
            return c.json(
              {
                error:
                  ticket.status === "voided"
                    ? "that sale was already voided"
                    : "that sale is already paid for — refund it instead",
              },
              409,
            );
          }
          /*
           * Open, but somebody has already paid.
           *
           * The first share of a split bill places the order and takes that
           * person's money, and the ticket stays open for the rest of the
           * table. A void here emptied a basket that was already an order and
           * marked the sale voided — the share's cash stayed in the drawer,
           * the order kept its stock, and nothing gave anybody's money back.
           * The bill is finished and then refunded, which reverses all of it.
           */
          if (ticket.orderId) {
            return c.json(
              {
                error:
                  "part of this bill is already paid — take the rest, then refund it",
              },
              409,
            );
          }

          const body = (await c.req.json().catch(() => ({}))) as {
            lineId?: string;
            quantity?: number;
            reason?: string;
          };
          const reason = asText(body.reason, "reason").trim();
          if (!reason) return c.json({ error: "say why" }, 400);

          const drawer = await openDrawerFor(orgId, userId);
          const lines = view?.lines ?? [];

          if (body.lineId) {
            const line = lines.find((l) => l.id === body.lineId);
            if (!line) return c.json({ error: "no such line" }, 404);
            if (!checkout) return c.json({ error: "no such line" }, 404);

            const wanted =
              asWholeNumberOrNothing(body.quantity, "quantity") ??
              line.quantity;
            if (wanted <= 0 || wanted > line.quantity) {
              return c.json({ error: "that is not how many there are" }, 400);
            }
            const left = line.quantity - wanted;

            /*
             * Cancelling and voiding are different acts, and until this week the
             * till could not tell them apart.
             *
             * Taking off something nobody has started is a keystroke. Taking off
             * something a chef is part way through is a plate of food off the
             * business, and it is the oldest trick there is: ring it, let the
             * kitchen make it, take the money, void it once the customer has gone.
             * The reference gates the second one and not the first, which is the
             * best single control in either of them — and it needed a record of
             * having told a kitchen anything, which there now is.
             *
             * `pos:refund` is the manager check this module already uses for a
             * discount past a counter's limit. `approvedBy` is the same person when
             * a manager rings it themselves, and that is the honest record: there
             * is no till PIN here to pretend somebody else was standing there.
             */
            const already = await firedByLine(orgId, ticket.id);
            const cooked = Math.min(wanted, already.get(line.id) ?? 0);
            let voidApprovedBy: string | null = null;
            if (cooked > 0) {
              const policy = await posSettingsFor(orgId);
              if (policy.voidMadeNeedsManager) {
                const manager = await mayAccess(c.req.raw.headers, {
                  pos: ["refund"],
                });
                if (!manager) {
                  return c.json(
                    {
                      error:
                        "the kitchen has already made that — a manager has to void it",
                    },
                    403,
                  );
                }
                voidApprovedBy = userId;
              }
            }

            await shop().setLine(checkout, line.variantId, left, {
              key: line.variationKey,
            });
            /*
             * The kitchen is told, if the kitchen was ever told.
             *
             * Cutting a line that has been fired is the moment this matters most:
             * somebody is part way through cooking it. `recallFired` writes a
             * negative row — never deletes the positive one — so the pass sees
             * "cancel two burgers" and the fact that it was rung, sent and pulled
             * survives.
             *
             * After `setLine`, never before: it reconciles against what the sale now
             * says rather than against a figure passed to it, so four rung and two
             * fired and two voided recalls nothing — the two being cancelled are the
             * two nobody was ever told to cook. Unconditional, because a line that
             * was never fired recalls nothing anyway and a check on the order type
             * here is a second place the question could be answered differently.
             */
            await recallFired(orgId, ticket, { userId });
            if (left === 0) {
              // The choices go with the line they were made against. Left behind
              // they would be a receipt's worth of oat milk on a sale with no
              // coffee in it.
              await db
                .delete(ticketLineModifiers)
                .where(
                  and(
                    eq(ticketLineModifiers.ticketId, ticket.id),
                    eq(ticketLineModifiers.lineId, line.id),
                  ),
                );
            }

            const [row] = await db
              .insert(adjustments)
              .values({
                organizationId: orgId,
                ticketId: ticket.id,
                lineId: line.id,
                kind: "void",
                amountCents: wanted * line.unitPriceCents,
                reason,
                performedBy: userId,
                approvedBy: voidApprovedBy,
                drawerId: drawer?.id ?? null,
              })
              .returning();
            return c.json({ void: row });
          }

          // The whole sale. Every line off, and the ticket carries `voided` for
          // ever rather than being deleted — a sale that can disappear is a sale
          // nobody can count.
          const total = view?.totals.totalCents ?? 0;
          if (checkout) {
            for (const line of lines) {
              await shop().setLine(checkout, line.variantId, 0, {
                key: line.variationKey,
              });
            }
          }
          // Everything the kitchen has, back off it. After the basket is emptied, so
          // that "what the sale still wants" is the nothing it now is.
          await recallFired(orgId, ticket, { userId });
          await db
            .delete(ticketLineModifiers)
            .where(eq(ticketLineModifiers.ticketId, ticket.id));

          const [row] = await db
            .insert(adjustments)
            .values({
              organizationId: orgId,
              ticketId: ticket.id,
              kind: "void",
              amountCents: total,
              reason,
              performedBy: userId,
              drawerId: drawer?.id ?? null,
            })
            .returning();
          const [voided] = await db
            .update(tickets)
            .set({ status: "voided", closedAt: new Date() })
            .where(eq(tickets.id, ticket.id))
            .returning();

          return c.json({ ticket: voided, void: row });
        },
      ),
  );

  /**
   * Money off, with a reason and a ceiling.
   *
   * The ceiling is the control. An unlimited discount button is a refund with
   * no paperwork: the money leaves the business either way and only one of the
   * two ways is counted. So a counter shift may take a little off, and past
   * that the person who is trusted to hand money back has to be the one doing
   * it — which is `pos:refund`, the permission the business already grants for
   * exactly that judgement.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/discount",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    (c: RouteContext) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const userId = c.get("session").user.id;
          const found = await ticketWithBasket(orgId, c.req.param("id") ?? "");
          if ("error" in found)
            return c.json({ error: found.error }, found.status);
          const { ticket, view } = found;

          if (ticket.status !== "open") {
            return c.json({ error: "that sale is no longer open" }, 409);
          }
          // Part-paid, for the reason the void gives: the shares were fixed when
          // the bill was split, so money off now is money nobody collects less of.
          if (ticket.orderId) {
            return c.json({ error: "part of this bill is already paid" }, 409);
          }

          const body = (await c.req.json().catch(() => ({}))) as {
            lineId?: string;
            percent?: number;
            amountCents?: number;
            reason?: string;
          };
          const reason = asText(body.reason, "reason").trim();
          // Required, and not as ceremony: a discount with no reason is
          // indistinguishable from a discount given to a friend.
          if (!reason) return c.json({ error: "say why" }, 400);

          const lines = view?.lines ?? [];
          const line = body.lineId
            ? lines.find((l) => l.id === body.lineId)
            : undefined;
          if (body.lineId && !line)
            return c.json({ error: "no such line" }, 404);

          const base = line
            ? line.quantity * line.unitPriceCents
            : (view?.totals.totalCents ?? 0);
          if (base <= 0)
            return c.json({ error: "there is nothing to discount" }, 400);

          const asked = amountFrom(body, base);
          if (typeof asked !== "number") return c.json(asked, 400);
          if (asked > base) {
            return c.json(
              { error: "that is more than the sale is worth" },
              400,
            );
          }

          // Everything already taken off counts towards the ceiling too, or three
          // discounts of the allowed size are an unlimited discount in instalments.
          const already = await reliefFor(orgId, ticket.id);
          const ticketTotal = view?.totals.totalCents ?? 0;
          if (already.discountCents + already.compCents + asked > ticketTotal) {
            return c.json(
              { error: "that would take more off than the sale is worth" },
              400,
            );
          }

          const policy = await posSettingsFor(orgId);
          let approvedBy: string | null = null;
          if (
            beyond(
              already.discountCents + asked,
              ticketTotal,
              policy.staffDiscountMaxPct,
              policy.staffDiscountMaxCents,
            )
          ) {
            const manager = await mayAccess(c.req.raw.headers, {
              pos: ["refund"],
            });
            if (!manager) {
              return c.json(
                {
                  error: `a manager has to approve more than ${ceiling(policy.staffDiscountMaxPct, policy.staffDiscountMaxCents)} off`,
                },
                403,
              );
            }
            if (
              beyond(
                already.discountCents + asked,
                ticketTotal,
                policy.managerDiscountMaxPct,
                policy.managerDiscountMaxCents,
              )
            ) {
              return c.json(
                {
                  error: `nobody here may take more than ${ceiling(policy.managerDiscountMaxPct, policy.managerDiscountMaxCents)} off`,
                },
                403,
              );
            }
            // Whose authority it took. The same person when a manager rings the
            // sale themselves, and that is the honest record: there is no till PIN
            // to pretend somebody else stood there.
            approvedBy = userId;
          }

          const drawer = await openDrawerFor(orgId, userId);
          const [row] = await db
            .insert(adjustments)
            .values({
              organizationId: orgId,
              ticketId: ticket.id,
              lineId: line?.id ?? null,
              kind: "discount",
              amountCents: asked,
              reason,
              performedBy: userId,
              approvedBy,
              drawerId: drawer?.id ?? null,
            })
            .returning();

          return c.json({
            discount: row,
            dueCents:
              ticketTotal - already.discountCents - already.compCents - asked,
          });
        },
      ),
  );

  /**
   * Given away, deliberately.
   *
   * A manager's act, because it is the same decision a refund is — something
   * leaves the business and nobody pays for it — and it lands in the books as
   * an expense rather than as revenue that never arrived.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/comp",
    requireSession(),
    requirePermission({ pos: ["refund"] }),
    moduleOnly,
    (c: RouteContext) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const userId = c.get("session").user.id;
          const found = await ticketWithBasket(orgId, c.req.param("id") ?? "");
          if ("error" in found)
            return c.json({ error: found.error }, found.status);
          const { ticket, view } = found;

          if (ticket.status !== "open") {
            return c.json({ error: "that sale is no longer open" }, 409);
          }
          // Part-paid, for the reason the void gives: the shares were fixed when
          // the bill was split, so money off now is money nobody collects less of.
          if (ticket.orderId) {
            return c.json({ error: "part of this bill is already paid" }, 409);
          }

          const body = (await c.req.json().catch(() => ({}))) as {
            lineId?: string;
            amountCents?: number;
            reason?: string;
          };
          const reason = asText(body.reason, "reason").trim();
          if (!reason) return c.json({ error: "say why" }, 400);

          const lines = view?.lines ?? [];
          const line = body.lineId
            ? lines.find((l) => l.id === body.lineId)
            : undefined;
          if (body.lineId && !line)
            return c.json({ error: "no such line" }, 404);

          const ticketTotal = view?.totals.totalCents ?? 0;
          const base = line ? line.quantity * line.unitPriceCents : ticketTotal;
          if (base <= 0)
            return c.json({ error: "there is nothing to comp" }, 400);

          // A comp with no amount is the whole of whatever is being comped, which
          // is what the word means at a counter.
          const asked =
            asWholeNumberOrNothing(body.amountCents, "amountCents") ?? base;
          if (asked <= 0 || asked > base) {
            return c.json({ error: "that is not what it costs" }, 400);
          }

          const already = await reliefFor(orgId, ticket.id);
          if (already.discountCents + already.compCents + asked > ticketTotal) {
            return c.json(
              { error: "that would give away more than the sale is worth" },
              400,
            );
          }

          const drawer = await openDrawerFor(orgId, userId);
          const [row] = await db
            .insert(adjustments)
            .values({
              organizationId: orgId,
              ticketId: ticket.id,
              lineId: line?.id ?? null,
              kind: "comp",
              amountCents: asked,
              reason,
              performedBy: userId,
              // A comp needs no second signature: the permission to do it at all
              // is the authority, and recording the actor twice would say nothing.
              drawerId: drawer?.id ?? null,
            })
            .returning();

          return c.json({
            comp: row,
            dueCents:
              ticketTotal - already.discountCents - already.compCents - asked,
          });
        },
      ),
  );

  /**
   * Money back, after the sale.
   *
   * The whole sale, not part of it — a stated limitation rather than an
   * oversight, and the reason is not the arithmetic.
   *
   * Shop's refund path is idempotent because an order refunds *once*: the
   * guard against a processor redelivering a refund event is the order's own
   * status, and nothing anywhere records which refund event has already been
   * applied. Handing back part of a sale means an order that can be refunded
   * again, which means that guard stops guarding — and a till queue draining
   * after an outage is exactly the thing it was put there to stop. Giving a
   * customer their money back twice is a worse defect than not being able to
   * give back half of it, and closing this properly is a per-event
   * idempotency record in Shop, not a branch here.
   *
   * Until then: a business that needs to give part of something back voids
   * the difference before the sale completes, or refunds and re-rings.
   *
   * What it posts, through Shop's own payment path so a counter refund and a
   * website refund are the same event: the sale reversed in full — Dr Income,
   * Dr Tax Payable, Cr Cash — plus a reversal of whatever discount or comp
   * rode on it, so every account ends exactly where it started.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/refund",
    requireSession(),
    requirePermission({ pos: ["refund"] }),
    moduleOnly,
    (c: RouteContext) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const orgId = activeOrganizationId(c.get("session"));
          const userId = c.get("session").user.id;
          const [ticket] = await db
            .select()
            .from(tickets)
            .where(
              and(
                eq(tickets.id, c.req.param("id") ?? ""),
                eq(tickets.organizationId, orgId),
              ),
            )
            .limit(1);
          if (!ticket) return c.json({ error: "no such ticket" }, 404);

          const body = (await c.req.json().catch(() => ({}))) as {
            reason?: string;
            /**
             * How much to hand back, where it is not the whole sale.
             *
             * Absent means all of what is left, which is the common case and was
             * the only case until the Shop learned to apportion one. A figure is
             * "one of the three coffees came back" — worked out by whoever is
             * standing there, because only they know which.
             */
            amountCents?: number;
            /**
             * Which line came back, where it is a line rather than a figure.
             *
             * "One of the three coffees" rather than "£10". The till works the
             * amount out from the sale, which is one fewer thing for somebody to
             * get wrong in front of a customer — and it is the only way the stock
             * and the record can say *what* came back rather than how much.
             */
            lineId?: string;
            /** How many of it. All of them when nobody says. */
            quantity?: number;
            /**
             * Whether the goods go back on the shelf.
             *
             * Decided for the counter and overridable by it. The till knows
             * something nothing else does: whether the kitchen was ever told to
             * make this. A coffee that was made does not go back; a bag of beans
             * that never left the shelf does.
             */
            restock?: boolean;
            operationId?: string;
          };
          const reason = asText(body.reason, "reason").trim();
          if (!reason) return c.json({ error: "say why" }, 400);
          const unitsAsked = asWholeNumberOrNothing(body.quantity, "quantity");
          const amountAsked = asWholeNumberOrNothing(
            body.amountCents,
            "amountCents",
          );

          if (!ticket.orderId || ticket.status !== "closed") {
            return c.json(
              {
                error:
                  ticket.status === "open"
                    ? "nobody has paid for that yet — void it instead"
                    : "there is nothing to refund",
              },
              409,
            );
          }

          const done = await once(
            orgId,
            body.operationId,
            "refund",
            ticket.id,
            async () => {
              /*
               * What is left to give back, rather than whether anything was.
               *
               * This refused a second refund outright, which was exact while a
               * sale could only be refunded whole. Now that part of one can come
               * back, the question is a balance: three coffees sold and one
               * returned leaves two refundable, and a flat refusal would send the
               * customer away or the cashier to the drawer.
               */
              const paidBefore = ticket.paidCents ?? 0;
              const back = await db
                .select({
                  refunded: sql<number>`coalesce(sum(${adjustments.amountCents}), 0)::int`,
                })
                .from(adjustments)
                .where(
                  and(
                    eq(adjustments.organizationId, orgId),
                    eq(adjustments.ticketId, ticket.id),
                    eq(adjustments.kind, "refund"),
                  ),
                );
              const refundedSoFar = back[0]?.refunded ?? 0;
              const remaining = paidBefore - refundedSoFar;
              if (remaining <= 0) {
                return {
                  failed: "that sale has already been refunded in full",
                  status: 409,
                };
              }

              const orderId = ticket.orderId as string;

              /*
               * A line, where one was named, rather than a figure.
               *
               * "One of the three coffees" is what somebody at a counter actually
               * has in front of them, and working the money out from it is one
               * fewer thing to get wrong while a customer watches. The share comes
               * from the Shop because only the Shop knows the sale's total — on a
               * discounted sale the goods and the money are two figures, and this
               * module has already been caught conflating them once today.
               */
              let line: Awaited<
                ReturnType<ReturnType<typeof shop>["lineShare"]>
              > = null;
              let units = 0;
              /** How many of this line have already gone back. */
              let unitsBefore = 0;
              if (body.lineId) {
                line = await shop().lineShare(orgId, orderId, body.lineId);
                if (!line) {
                  return {
                    failed: "that is not a line on this sale",
                    status: 404,
                  };
                }

                /*
                 * What has already been refunded off *this line*, in units.
                 *
                 * The share is a cumulative allocation — `upTo(before + n)` less
                 * `upTo(before)` — so it has to know. An amount cannot say how many
                 * items it was, which is why the adjustment carries a quantity.
                 */
                const gone = await db
                  .select({
                    units: sql<number>`coalesce(sum(${adjustments.quantity}), 0)::int`,
                  })
                  .from(adjustments)
                  .where(
                    and(
                      eq(adjustments.organizationId, orgId),
                      eq(adjustments.ticketId, ticket.id),
                      eq(adjustments.kind, "refund"),
                      eq(adjustments.lineId, line.lineId),
                    ),
                  );
                unitsBefore = gone[0]?.units ?? 0;

                const left = line.quantity - unitsBefore;
                units = unitsAsked ?? left;
                if (units <= 0 || units > left) {
                  return {
                    failed:
                      left <= 0
                        ? "all of that line has been refunded"
                        : `there ${left === 1 ? "is" : "are"} ${left} of those left to refund`,
                    status: 400,
                  };
                }
              }

              const asked = line
                ? line.upTo(unitsBefore + units) - line.upTo(unitsBefore)
                : (amountAsked ?? remaining);
              if (asked <= 0 || asked > remaining) {
                return {
                  failed: line
                    ? `that line comes to ${(asked / 100).toFixed(2)} and there is ` +
                      `${(remaining / 100).toFixed(2)} left to refund`
                    : `there is ${(remaining / 100).toFixed(2)} left to refund on that sale`,
                  status: 400,
                };
              }

              /** Whether this refund is the one that finishes the sale. */
              const finishing = asked >= remaining;

              /*
               * What is sent is what the customer is handed back, and nothing else.
               *
               * Not the price of the goods, which on a discounted sale is a larger
               * figure: the Shop derives that itself, because the money off was
               * posted separately as relief by this module and only the Shop knows
               * what the order was worth.
               *
               * There were briefly two conversions — this side turning the paid
               * figure into a goods figure and the Shop turning it back — which
               * round-tripped on an undiscounted sale and would have over-refunded
               * a discounted one by the discount. One conversion, on the side that
               * holds the total.
               */
              /*
               * Out of the same box it went into, and only what went into it.
               *
               * A card sale is refunded at the processor; taking its value out of
               * the drawer would leave the shift short by the whole sale and the
               * books wrong by twice it. A split sale gives back only its cash half
               * — the rounded half, because that is the money that was counted in.
               * Negative because it left: the sign is the whole record, and nothing
               * that sums drawer events has to know what a refund is.
               *
               * The fallback is for sales rung up before the till could split one,
               * whose whole value went whichever single way they say.
               */
              const cashOnSale =
                ticket.cashCents ??
                (ticket.tenderMethod === "cash" ? paidBefore : 0);
              /*
               * A part refund takes its share out of the drawer, not all of it.
               *
               * A sale settled half in cash and half on a card, refunded by a
               * third, gives back a third of each — the cash out of the box, the
               * card at the processor. Taken cash-first instead, the first partial
               * refund of a mostly-card sale would empty the drawer and leave the
               * books short by the difference.
               *
               * **The difference of two running totals, not a share of this part.**
               * Rounding each part on its own leaves a cent behind: three refunds
               * of a third of 1000 cash is 333 three times and the drawer is a
               * penny over for ever. Allocating cumulatively and taking the step
               * sums to exactly the cash on the sale by construction, which is the
               * same reason this module apportions tax the way it does.
               */
              const cashShare = (upTo: number) =>
                paidBefore > 0
                  ? Math.round((cashOnSale * upTo) / paidBefore)
                  : 0;
              const fromDrawer =
                cashShare(refundedSoFar + asked) - cashShare(refundedSoFar);
              const cardOnSale =
                ticket.cardCents ??
                (ticket.tenderMethod === "card" ? paidBefore : 0);
              const cardShare = (upTo: number) =>
                paidBefore > 0
                  ? Math.round((cardOnSale * upTo) / paidBefore)
                  : 0;
              const relief = await reliefFor(orgId, ticket.id);
              const shareUpTo = (paidSoFar: number, whole: number) =>
                paidBefore > 0
                  ? Math.round((whole * paidSoFar) / paidBefore)
                  : 0;
              const reliefStep = {
                discountCents:
                  shareUpTo(refundedSoFar + asked, relief.discountCents) -
                  shareUpTo(refundedSoFar, relief.discountCents),
                compCents:
                  shareUpTo(refundedSoFar + asked, relief.compCents) -
                  shareUpTo(refundedSoFar, relief.compCents),
                discountTaxCents:
                  shareUpTo(
                    refundedSoFar + asked,
                    ticket.discountTaxCents ?? 0,
                  ) - shareUpTo(refundedSoFar, ticket.discountTaxCents ?? 0),
              };
              const cardStep =
                cardShare(refundedSoFar + asked) - cardShare(refundedSoFar);

              /*
               * And the card's share back to the card, where the till drove the
               * reader that took it.
               *
               * The books moved it out of Payments in Transit and nothing asked
               * the processor for anything, so the customer was told they had
               * their money back and their card said otherwise. A slip keyed in
               * off a standalone machine is still refunded on that machine.
               *
               * Placed the way the card share is: the difference of two running
               * totals, laid along the reader payments in the order they were
               * taken, so each part of a part refund lands on a payment that
               * still has that much on it. Any card money beyond the readers' is
               * a slip's. Before the books, as the Shop's own refund is: one the
               * processor refuses changes nothing here.
               *
               * Known limit: a bill split across several readers whose second
               * payment is refused after the first went back has refunded the
               * first with nothing in the books; the cashier is told, and asks
               * again for what is left.
               */
              if (cardStep > 0) {
                const readers = await db
                  .select({
                    reference: cardPayments.reference,
                    amountCents: cardPayments.amountCents,
                  })
                  .from(cardPayments)
                  .where(
                    and(
                      eq(cardPayments.organizationId, orgId),
                      eq(cardPayments.ticketId, ticket.id),
                      eq(cardPayments.source, "stripe"),
                    ),
                  )
                  .orderBy(cardPayments.takenAt);
                const from = cardShare(refundedSoFar);
                const to = from + cardStep;
                let start = 0;
                const sends: {
                  reference: string;
                  cents: number;
                  at: number;
                }[] = [];
                for (const paid of readers) {
                  const end = start + paid.amountCents;
                  const at = Math.max(from, start);
                  const cents = Math.min(to, end) - at;
                  if (cents > 0)
                    sends.push({ reference: paid.reference, cents, at });
                  start = end;
                }
                if (sends.length > 0) {
                  const provider = await providerFor(orgId);
                  if (!provider?.refund) {
                    return {
                      failed:
                        "this was taken on the card reader and no processor is connected to give it back through",
                      status: 409,
                    };
                  }
                  const { currency } = await shop().settingsFor(orgId);
                  for (const send of sends) {
                    // Named by where on the bill this part starts, not by its
                    // amount: asked again after a timeout it is the same
                    // refund, and two equal parts are still two.
                    const back = await provider.refund(
                      send.reference,
                      send.cents,
                      currency,
                      `pos-refund:${send.reference}:${send.at}`,
                    );
                    if (!back.ok) {
                      return {
                        failed:
                          back.message ?? "the processor refused the refund",
                        status: 409,
                      };
                    }
                  }
                }
              }

              const applied = await shop().applyPaymentEvent(orgId, {
                reference: orderId,
                status: "refunded",
                /*
                 * Per refund, not per ticket.
                 *
                 * It was `pos-refund:<ticket>`, which is exactly right for a sale
                 * refunded once and silently swallows the second half of one
                 * refunded twice — the Shop would answer "already applied" and the
                 * till would record an adjustment for money that never moved. The
                 * running total is what makes each one its own event, and it is a
                 * figure both sides already agree on.
                 */
                eventId: `pos-refund:${ticket.id}:${refundedSoFar + asked}`,
                amountCents: asked,
                // What goes back on the card, so it comes out of the processor's
                // balance and only the notes come out of Cash. The card's own
                // share, not what is left after the coins: those were rounded, and
                // the difference is the rounding, which is Cash's.
                cardCents: cardStep,
                // And the share of what was given away, which the relief reversal
                // below takes back out of Till Discounts Clearing.
                reliefCents: reliefStep.discountCents + reliefStep.compCents,
              });
              if (!applied.applied) {
                return {
                  failed: applied.reason ?? "that sale could not be refunded",
                  status: 409,
                };
              }

              /*
               * The relief comes back in the same proportion as the money.
               *
               * Whatever was given away on the way in comes back out of the books
               * on the way out, or Sales Discounts keeps a giveaway on a sale that
               * no longer exists. On a part refund that is a *share* of it — and an
               * earlier version of this reversed the lot only at the end, on the
               * reasoning that a third of a discount is arithmetic nobody agreed
               * to. That was wrong, and the test for a half refund of a discounted
               * sale said so: the Shop reverses the price of the goods, so until the
               * relief follows, the books claim Cash fell by more than left the
               * drawer. It is exactly as agreed as the tax apportionment the Shop
               * already does on the same refund.
               *
               * Cumulatively, like every other share here: the difference of two
               * running allocations sums to the whole by construction, where a
               * share of each part rounds adrift.
               */
              if (await postingAllowed(orgId, ticket.sandbox)) {
                await postRelief(orgId, ticket, reliefStep, {
                  orderId,
                  reversing: true,
                  // Each part its own entry, or the second share of one ticket
                  // would be skipped as already posted.
                  part: refundedSoFar + asked,
                });
                /*
                 * And the rounding, back where it came from — but only once the
                 * sale is finished.
                 *
                 * The customer handed over a figure the coins could round to;
                 * giving them back the exact sale would leave the drawer two cents
                 * out and the Cash Rounding account holding a gain on a sale that
                 * no longer exists.
                 *
                 * Not apportioned, and that is the difference from the relief above:
                 * rounding is a cent or two on one cash total, and a share of two
                 * cents is zero three times and two cents once depending on where
                 * the division falls. It belongs to the last refund, when the sale
                 * is whole again.
                 */
                if (finishing) {
                  await postRounding(orgId, ticket, ticket.roundingCents ?? 0, {
                    reversing: true,
                  });
                }
              }

              if (fromDrawer > 0) {
                await recordCash(orgId, userId, "refund", -fromDrawer, {
                  ticketId: ticket.id,
                  note: reason,
                });
              }

              /*
               * And whether the goods go back on the shelf.
               *
               * The till knows the one thing nothing else does: whether the kitchen
               * was ever told to make this. A coffee that was made does not come
               * back — the food is gone and pretending otherwise is how stock walks
               * out of a business — and a bag of beans that never left the shelf
               * does. That is the reference's own rule for a void of something in
               * preparation, applied to a refund, and it needed the record of
               * having fired an order to be answerable at all.
               *
               * Whole line only, because an allocation is a claim keyed by line and
               * there is no third of one to give back. Refunding one of three
               * returns the money and says so rather than rounding a claim.
               *
               * Overridable, because the counter is looking at the item and this is
               * looking at a row: a sealed bag handed back goes on the shelf even if
               * the kitchen was told, and a spoiled one does not even if it was not.
               */
              let restocked = false;
              if (line && unitsBefore + units === line.quantity) {
                const fired = await firedByLine(orgId, ticket.id);
                const made = (fired.get(line.lineId) ?? 0) > 0;
                const wanted =
                  body.restock !== undefined
                    ? asFlag(body.restock, "restock")
                    : !made;
                if (wanted) {
                  restocked = await shop().releaseLineStock(
                    orgId,
                    orderId,
                    line.lineId,
                  );
                }
              }

              const drawer = await openDrawerFor(orgId, userId);
              const [row] = await db
                .insert(adjustments)
                .values({
                  organizationId: orgId,
                  ticketId: ticket.id,
                  kind: "refund",
                  amountCents: asked,
                  // The line and how many of it, so the next refund of the same
                  // line can difference the allocation rather than round again.
                  lineId: line?.lineId ?? null,
                  quantity: line ? units : null,
                  reason,
                  performedBy: userId,
                  approvedBy: userId,
                  drawerId: drawer?.id ?? null,
                  orderId,
                })
                .returning();

              return {
                refund: row,
                refundedCents: asked,
                /** And what is still refundable after this one. */
                remainingCents: remaining - asked,
                /** What came back, where a line was named rather than a figure. */
                line: line ? { name: line.name, quantity: units } : undefined,
                /**
                 * Whether it went back on the shelf, so the screen can say which
                 * happened rather than leaving somebody to guess.
                 */
                restocked,
                /** What came out of the box, as against what went back to a card. */
                cashRefundedCents: fromDrawer,
                method: ticket.tenderMethod,
              };
            },
            body,
          );

          if ("failed" in done.result) {
            return c.json(
              { error: done.result.failed },
              (done.result.status as 400 | 409) ?? 400,
            );
          }
          return c.json({ ...done.result, replayed: done.replayed });
        },
      ),
  );

  /**
   * What is left to give back on a closed sale, line by line.
   *
   * A receipt deliberately carries no line ids — it is a document for a
   * customer — so without this the till could name an amount and never a line,
   * and the line refund it can now do would have been unreachable from any
   * screen. This module's commonest bug, and the one it has a guard for.
   *
   * `pos:read`, not `pos:refund`: seeing what a sale was made of is seeing the
   * sale. Giving the money back is the privileged half and is its own route.
   */
  ctx.app.get(
    "/api/pos/tickets/:id/refundable",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.id, c.req.param("id") ?? ""),
            eq(tickets.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (!ticket.orderId || ticket.status !== "closed") {
        return c.json({ lines: [], remainingCents: 0, refundedCents: 0 });
      }

      const paid = ticket.paidCents ?? 0;
      const back = await db
        .select({
          refunded: sql<number>`coalesce(sum(${adjustments.amountCents}), 0)::int`,
        })
        .from(adjustments)
        .where(
          and(
            eq(adjustments.organizationId, orgId),
            eq(adjustments.ticketId, ticket.id),
            eq(adjustments.kind, "refund"),
          ),
        );
      const refunded = back[0]?.refunded ?? 0;

      const order = await shop().orderWithLines(orgId, ticket.orderId);
      const fired = await firedByLine(orgId, ticket.id);

      /*
       * Each line with its own share and whether the kitchen made it.
       *
       * The share comes from the Shop, one line at a time, because the Shop
       * holds the sale's total and this module has been caught conflating the
       * goods with the money once already today. `madeAlready` is the till's
       * own contribution and the reason this is worth showing: it decides
       * whether the goods go back on the shelf, and it is the one fact no other
       * part of the product has.
       */
      /*
       * How many of each line have already gone back, in one query.
       *
       * A line refunded twice has to show what is left of it rather than what
       * it was — and the share of the next unit depends on how many are gone,
       * because the allocation is cumulative.
       */
      const gone = await db
        .select({
          lineId: adjustments.lineId,
          units: sql<number>`coalesce(sum(${adjustments.quantity}), 0)::int`,
        })
        .from(adjustments)
        .where(
          and(
            eq(adjustments.organizationId, orgId),
            eq(adjustments.ticketId, ticket.id),
            eq(adjustments.kind, "refund"),
          ),
        )
        .groupBy(adjustments.lineId);
      const refundedUnits = new Map(
        gone.flatMap((row) => (row.lineId ? [[row.lineId, row.units]] : [])),
      );

      const lines = [];
      for (const line of order?.lines ?? []) {
        const share = await shop().lineShare(orgId, ticket.orderId, line.id);
        if (!share) continue;
        const already = refundedUnits.get(line.id) ?? 0;
        const left = line.quantity - already;
        // A line with nothing left is not offered. Showing it with a zero
        // beside it is a button that refuses when pressed.
        if (left <= 0) continue;
        lines.push({
          lineId: line.id,
          name: line.name,
          quantity: left,
          soldQuantity: line.quantity,
          refundedQuantity: already,
          wholeLineCents: share.upTo(line.quantity) - share.upTo(already),
          perUnitCents: share.upTo(already + 1) - share.upTo(already),
          madeAlready: (fired.get(line.id) ?? 0) > 0,
        });
      }

      return c.json({
        lines,
        refundedCents: refunded,
        remainingCents: Math.max(0, paid - refunded),
      });
    },
  );

  /** What this business allows, and what it costs to change it. */
  ctx.app.get(
    "/api/pos/settings",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [policy, shopSettings, place] = await Promise.all([
        posSettingsFor(orgId),
        shop().settingsFor(orgId),
        shop().shopPlace(orgId),
      ]);
      return c.json({
        settings: policy,
        /**
         * Where the counter stands, and what its coins can express.
         *
         * The till shows the rounding on the tender panel, so it has to know
         * the increment before anybody presses anything — and `null` in the
         * column means "whatever this market does", which only this side can
         * resolve.
         */
        place,
        cashRoundingCents:
          policy.cashRoundingCents ?? defaultRoundingFor(place.country),
        /*
         * What the shop prices in, said once so the till does not have to
         * decide. It was hardcoded to dollars, which put a $ in front of every
         * figure on a counter in Manchester.
         */
        currency: shopSettings.currency,
        /*
         * And how it writes that figure, resolved here because the till runs
         * in a browser that cannot reach `moneyLocale`. The counter's own
         * country, which is the same one the printed receipt uses: a screen
         * reading the total one way beside a slip reading it another is the
         * same sale written twice.
         */
        locale: moneyLocale(place.country),
        /** Whether this person may take a sale past the counter's own ceiling. */
        mayApprove: await mayAccess(c.req.raw.headers, { pos: ["refund"] }),
      });
    },
  );

  ctx.app.patch(
    "/api/pos/settings",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await posSettingsFor(orgId);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      for (const field of [
        "staffDiscountMaxPct",
        "managerDiscountMaxPct",
      ] as const) {
        const value = asWholeNumberOrNothing(body[field], field);
        if (value !== null) {
          if (value < 0 || value > 100) {
            return c.json({ error: "a percentage is 0 to 100" }, 400);
          }
          patch[field] = value;
        }
      }
      for (const field of [
        "staffDiscountMaxCents",
        "managerDiscountMaxCents",
        // Null is "follow the market", which is not the same as zero — zero is
        // a business saying it keeps a jar of pennies and means it.
        "cashRoundingCents",
      ] as const) {
        // Null is the way to say "no money ceiling", and is not the same as
        // leaving the field out.
        if (body[field] === null) patch[field] = null;
        else {
          const value = asStoredCentsOrNothing(body[field], field);
          if (value === null) continue;
          if (value < 0)
            return c.json({ error: "a ceiling is not negative" }, 400);
          patch[field] = value;
        }
      }
      /*
       * When the till asks how a sale is served.
       *
       * Checked against the two it can be rather than stored as whatever
       * arrived: a screen sending a third word would otherwise be saved
       * happily and read as neither, and the till would fall back to inline
       * for ever with nothing anywhere saying why.
       */
      /*
       * Whether a bill may be split, and how many ways.
       *
       * Both the owner's call. Some places split ten ways without blinking,
       * some cap it because a bill split twenty ways is twenty card fees on
       * one table, and some refuse outright. Null on the cap is no limit —
       * chosen, rather than a ceiling nobody has reached yet.
       */
      if (body.splitAllowed !== undefined) {
        patch.splitAllowed = asFlag(body.splitAllowed, "splitAllowed");
      }
      const ways = asWholeNumberOrNothing(body.splitMaxWays, "splitMaxWays");
      if (body.splitMaxWays === null) patch.splitMaxWays = null;
      else if (ways !== null) {
        if (ways < 2) {
          return c.json({ error: "a split is two ways or more" }, 400);
        }
        patch.splitMaxWays = ways;
      }

      /*
       * Whether voiding food the kitchen already has needs a manager.
       *
       * The owner's call, and the reason it is theirs: in a café where the
       * owner is the only manager, requiring one for every sent-back coffee
       * means walking to the till all day. A control somebody turns off
       * wholesale is worse than one they were allowed to size.
       */
      /*
       * Tipping, and the charge that is not a tip.
       *
       * Validated here rather than trusted, because the two are easy to confuse
       * and the consequences differ: a tip is a liability the business owes its
       * staff and a service charge is its own revenue.
       */
      for (const field of [
        "tipsEnabled",
        "serviceChargeEnabled",
        "serviceChargeTaxable",
      ] as const) {
        // True or false, or a 400: "yes" was quietly no change.
        if (body[field] !== undefined)
          patch[field] = asFlag(body[field], field);
      }

      if (body.tipBase !== undefined) {
        const base = asText(body.tipBase, "tipBase");
        if (base !== "subtotal" && base !== "total") {
          return c.json(
            { error: "a tip is suggested on the subtotal or the total" },
            400,
          );
        }
        patch.tipBase = base;
      }

      if (body.tipPresetsBp !== undefined) {
        const given = Array.isArray(body.tipPresetsBp)
          ? body.tipPresetsBp
          : null;
        if (!given) {
          return c.json(
            { error: "suggestions are a list of percentages" },
            400,
          );
        }
        const presets = given.map(Number);
        if (
          presets.some((bp) => !Number.isInteger(bp) || bp <= 0 || bp > 10_000)
        ) {
          return c.json(
            { error: "a suggestion is between 0 and 100 per cent" },
            400,
          );
        }
        // An empty list is "ask, but suggest nothing", which is a real answer.
        patch.tipPresetsBp = presets;
      }

      if (body.serviceChargeBp !== undefined) {
        const bp = asWholeNumber(body.serviceChargeBp, "serviceChargeBp");
        if (!Number.isInteger(bp) || bp < 0 || bp > 10_000) {
          return c.json(
            { error: "a service charge is between 0 and 100 per cent" },
            400,
          );
        }
        patch.serviceChargeBp = bp;
      }

      if (body.serviceChargeMinGuests !== undefined) {
        if (body.serviceChargeMinGuests === null) {
          patch.serviceChargeMinGuests = null;
        } else {
          const n = asWholeNumber(
            body.serviceChargeMinGuests,
            "serviceChargeMinGuests",
          );
          if (!Number.isInteger(n) || n < 1) {
            return c.json({ error: "a party is one person or more" }, 400);
          }
          patch.serviceChargeMinGuests = n;
        }
      }

      if (body.serviceChargeNote !== undefined) {
        const note = asText(body.serviceChargeNote, "serviceChargeNote").trim();
        patch.serviceChargeNote = note || null;
      }

      /*
       * A charge cannot be switched on without the words that disclose it.
       *
       * In at least one of our markets a required charge is lawful only once it
       * has been clearly disclosed in advance, and a blank box is a business
       * that has not disclosed it. Refused at the door as well as ignored at the
       * till, so an owner finds out while they are looking at the screen rather
       * than wondering later why nothing was ever charged.
       *
       * Checked against the merged state, not the patch: switching the charge on
       * in one request and the wording in another has to end up refused the same
       * way as doing both at once.
       */
      const current = await posSettingsFor(orgId);
      const willBeEnabled =
        patch.serviceChargeEnabled ?? current.serviceChargeEnabled;
      const willHaveNote =
        patch.serviceChargeNote === undefined
          ? current.serviceChargeNote
          : patch.serviceChargeNote;
      if (willBeEnabled && !willHaveNote) {
        return c.json(
          {
            error:
              "say what your menu says about the charge — it can only be added when customers were told in advance",
          },
          400,
        );
      }

      /*
       * How a tip is shared out, and the only rule the product enforces about
       * it: the parts have to be the whole.
       *
       * A pool that sums to 9,999 basis points loses a penny of somebody's
       * evening on every bill and one that sums to 10,001 pays out money the
       * business never took.
       *
       * What it does *not* enforce is who may be in the pool. A house share is
       * unremarkable on a service charge — that money is the business's own —
       * and on a voluntary tip the rules differ by country and by state. The
       * screen says so beside the field; the decision is the owner's.
       */
      if (body.tipShares !== undefined) {
        const given = Array.isArray(body.tipShares) ? body.tipShares : null;
        if (!given) {
          return c.json({ error: "shares are a list" }, 400);
        }
        // Each read or refused by name: `Number([])` was a share of nought.
        const shares = given.map((raw, i) => {
          const row = (raw ?? {}) as Record<string, unknown>;
          return {
            to: asTextOrNothing(row.to, `tipShares[${i}].to`) ?? "",
            bp: asWholeNumber(row.bp, `tipShares[${i}].bp`),
          };
        });
        const places = ["server", "bar", "kitchen", "house"];
        if (
          shares.some(
            (sh) =>
              !places.includes(sh.to) || !Number.isInteger(sh.bp) || sh.bp < 0,
          )
        ) {
          return c.json(
            {
              error:
                "a share goes to the server, the bar, the kitchen or the house",
            },
            400,
          );
        }
        if (shares.reduce((n, sh) => n + sh.bp, 0) !== 10_000) {
          return c.json(
            { error: "the shares have to add up to 100 per cent exactly" },
            400,
          );
        }
        patch.tipShares = shares;
      }

      if (body.voidMadeNeedsManager !== undefined) {
        patch.voidMadeNeedsManager = asFlag(
          body.voidMadeNeedsManager,
          "voidMadeNeedsManager",
        );
      }

      /*
       * The phrases a counter taps instead of typing.
       *
       * Whole list in, whole list out, because that is how it is edited: a
       * business adds "extra hot" and reorders the three it uses most, and a
       * per-phrase route would be three calls to do one thing. Trimmed, blanks
       * dropped, duplicates dropped — the same phrase twice is two buttons
       * that do the same thing on a screen read at a glance — and capped, so
       * one is a chip rather than a paragraph and the row cannot be made the
       * size of a book.
       */
      // A list or a refusal, as the tip presets are: anything else was
      // skipped with a 200 beside whatever else the save held.
      if (body.notePresets !== undefined && !Array.isArray(body.notePresets)) {
        return c.json({ error: "notePresets is a list of phrases" }, 400);
      }
      if (Array.isArray(body.notePresets)) {
        const seen = new Set<string>();
        patch.notePresets = (body.notePresets as unknown[])
          .map((one, i) =>
            (asTextOrNothing(one, `notePresets[${i}]`) ?? "")
              .trim()
              .slice(0, 40),
          )
          .filter((one) => {
            if (!one || seen.has(one.toLowerCase())) return false;
            seen.add(one.toLowerCase());
            return true;
          })
          .slice(0, 20);
      }

      const servingPrompt = asTextOrNothing(
        body.servingPrompt,
        "servingPrompt",
      );
      if (servingPrompt !== null) {
        if (!["inline", "first"].includes(servingPrompt)) {
          return c.json({ error: "a till asks inline, or first" }, 400);
        }
        patch.servingPrompt = servingPrompt;
      }

      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [saved] = await db
        .update(posSettings)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(posSettings.organizationId, orgId))
        .returning();
      return c.json({ settings: saved });
    },
  );
}
