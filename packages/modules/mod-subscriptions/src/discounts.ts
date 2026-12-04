import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, gte, isNull, lte, or, schema, sql } from "@sentrello/db";
import { toBaseCents } from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  PeriodClosedError,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { asStoredCents, asWholeNumber } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { subscriptionDiscounts } from "./schema";

/**
 * Discounts on a subscription — the arithmetic, the sweep, and the routes.
 *
 * The design itself is documented on the table in `schema.ts`. The one-line
 * version: the discount is written into the profile's own price, because that
 * is the only place the scheduler reads, and everything downstream of the
 * raise — the invoice, the email, the pay link, the issue entry — is then
 * right without knowing discounts exist.
 */

/**
 * What comes off, exactly.
 *
 * A percentage is taken off the *unit* price — round(unit × bp / 10,000),
 * the Shop's formula — so five seats at 20% off are five seats at the same
 * discounted rate and the line total is exact at any quantity. A fixed
 * amount is off the *period's bill*, because "5.00 off a month" means the
 * bill and not each seat; it must divide by the seat count, since the
 * scheduler can only bill quantity × a whole number of cents, and a
 * near-miss price would bill the wrong cents forever. That constraint is
 * refused loudly at grant time rather than rounded past quietly.
 */
/**
 * What a discount is attached to, and therefore what a change of plan does to
 * it. The column's own documentation in `schema.ts` carries the reasoning.
 */
export const DISCOUNT_FOLLOWS = ["plan", "customer"] as const;
export type DiscountFollows = (typeof DISCOUNT_FOLLOWS)[number];

export const isDiscountFollows = (v: unknown): v is DiscountFollows =>
  typeof v === "string" && (DISCOUNT_FOLLOWS as readonly string[]).includes(v);

export function discountedUnitPrice(
  kind: string,
  value: number,
  unitPriceCents: number,
  quantity: number,
):
  | { appliedUnitPriceCents: number; perPeriodCents: number }
  | { error: string } {
  if (!Number.isInteger(value) || value <= 0) {
    return { error: "the discount must be a positive whole number" };
  }
  if (kind === "percent") {
    if (value > 10_000) return { error: "a percentage tops out at 100%" };
    const offPerUnit = Math.round((unitPriceCents * value) / 10_000);
    if (offPerUnit <= 0) return { error: "that discount comes to nothing" };
    return {
      appliedUnitPriceCents: unitPriceCents - offPerUnit,
      perPeriodCents: offPerUnit * quantity,
    };
  }
  if (kind === "fixed") {
    if (value % quantity !== 0) {
      return {
        error: `an amount off must divide by the ${quantity} seats — use a percentage, or an amount that divides`,
      };
    }
    const offPerUnit = Math.min(value / quantity, unitPriceCents);
    if (offPerUnit <= 0) return { error: "that discount comes to nothing" };
    return {
      appliedUnitPriceCents: unitPriceCents - offPerUnit,
      perPeriodCents: offPerUnit * quantity,
    };
  }
  return { error: "a discount is percent or fixed" };
}

/**
 * Ends whatever discount stands on a profile, restoring the list price only
 * when the discounted price is still the one on the row. A price somebody
 * set by hand in the meantime is an agreement of its own, and a background
 * job silently overwriting it would be this module deciding a price nobody
 * asked it to.
 */
export async function endOpenDiscount(
  orgId: string,
  profileId: string,
  reason: "expired" | "removed" | "superseded",
  now: Date = new Date(),
): Promise<boolean> {
  const [open] = await db
    .select()
    .from(subscriptionDiscounts)
    .where(
      and(
        eq(subscriptionDiscounts.organizationId, orgId),
        eq(subscriptionDiscounts.profileId, profileId),
        isNull(subscriptionDiscounts.endedAt),
      ),
    )
    .limit(1);
  if (!open) return false;

  await db.transaction(async (tx) => {
    await tx
      .update(subscriptionDiscounts)
      .set({ endedAt: now, endReason: reason })
      .where(
        and(
          eq(subscriptionDiscounts.organizationId, orgId),
          eq(subscriptionDiscounts.id, open.id),
        ),
      );
    if (reason !== "superseded") {
      await tx
        .update(schema.recurringProfiles)
        .set({ unitPriceCents: open.listUnitPriceCents })
        .where(
          and(
            eq(schema.recurringProfiles.id, profileId),
            eq(schema.recurringProfiles.organizationId, orgId),
            // Restore only over the price this discount wrote.
            eq(
              schema.recurringProfiles.unitPriceCents,
              open.appliedUnitPriceCents,
            ),
          ),
        );
    }
  });
  return true;
}

/**
 * How many invoices a discount has actually covered.
 *
 * A period counts when it started while the discount stood *and* its line
 * still bills the discounted unit price — the same two questions the sweep
 * asks before it grosses an invoice up, because a price edited by hand means
 * the invoice does not say what the discount row says.
 */
export async function billedPeriods(discount: {
  organizationId: string;
  profileId: string;
  appliedFrom: Date;
  appliedUnitPriceCents: number;
}): Promise<number> {
  const rows = await db
    .select({ id: schema.recurringPeriods.id })
    .from(schema.recurringPeriods)
    .innerJoin(
      schema.invoiceLines,
      eq(schema.invoiceLines.invoiceId, schema.recurringPeriods.invoiceId),
    )
    .where(
      and(
        eq(schema.recurringPeriods.organizationId, discount.organizationId),
        eq(schema.recurringPeriods.profileId, discount.profileId),
        gte(schema.recurringPeriods.periodStart, discount.appliedFrom),
        eq(schema.invoiceLines.unitPriceCents, discount.appliedUnitPriceCents),
      ),
    );
  return rows.length;
}

/**
 * What a change of terms does to the discount standing on a subscription.
 *
 * Read-only, because the quote has to say what the subscriber will actually
 * be billed and a quote that writes is not a quote. `settleDiscountAfterChange`
 * makes the same answer true.
 *
 * The rule is one sentence: **a discount that follows the plan ends when the
 * plan or the agreed price does; every other discount carries over, re-priced
 * against the terms now agreed, with the periods already spent still spent.**
 *
 * Carrying it over is not generosity — it is the only answer that leaves the
 * row meaning something. A discount left standing against a price nothing
 * bills any more never matches another invoice, so a discount limited to
 * three months never reaches its third and never expires, and the business is
 * then refused when it tries to give the subscriber the offer it promised
 * instead ("a discount already stands"). Ending it or re-pointing it are the
 * only two states that stay true; leaving it is the one that rots.
 */
export type DiscountOutcome =
  | { kind: "none" }
  | { kind: "ends"; reason: "superseded" | "expired" }
  | {
      kind: "carries";
      id: string;
      /** The price it now comes off — today's agreement, not last quarter's. */
      listUnitPriceCents: number;
      appliedUnitPriceCents: number;
      perPeriodCents: number;
      periods: number | null;
    }
  | { error: string };

export async function discountAfterChange(
  orgId: string,
  profile: {
    id: string;
    planItemId: string | null;
    unitPriceCents: number | null;
  },
  target: {
    planItemId: string | null;
    unitPriceCents: number;
    quantity: number;
  },
): Promise<DiscountOutcome> {
  const [open] = await db
    .select()
    .from(subscriptionDiscounts)
    .where(
      and(
        eq(subscriptionDiscounts.organizationId, orgId),
        eq(subscriptionDiscounts.profileId, profile.id),
        isNull(subscriptionDiscounts.endedAt),
      ),
    )
    .limit(1);
  if (!open) return { kind: "none" };

  /*
   * What the price *is* after this change, before the discount comes off it.
   *
   * `resolveTarget` answers "the price the subscription carries" when nobody
   * asked for a new one — and while a discount stands that is the discounted
   * figure, not the agreed one. Taking it at face value would read every seat
   * change as a price cut and end the discount on it.
   */
  const priceAsked = target.unitPriceCents !== profile.unitPriceCents;
  const listUnitPriceCents = priceAsked
    ? target.unitPriceCents
    : open.listUnitPriceCents;

  /*
   * Compared against the discount's own record of the list price, not against
   * what the profile currently bills — a move onto a plan that happens to
   * list at the discounted figure is still a move onto another plan.
   */
  const movedOn =
    target.planItemId !== profile.planItemId ||
    listUnitPriceCents !== open.listUnitPriceCents;
  if (open.follows === "plan" && movedOn) {
    return { kind: "ends", reason: "superseded" };
  }

  const priced = discountedUnitPrice(
    open.kind,
    open.value,
    listUnitPriceCents,
    target.quantity,
  );
  if ("error" in priced) {
    return { error: `the discount on this subscription — ${priced.error}` };
  }

  if (open.periods !== null) {
    const left = open.periods - (await billedPeriods(open));
    if (left <= 0) return { kind: "ends", reason: "expired" };
    return {
      kind: "carries",
      id: open.id,
      listUnitPriceCents,
      appliedUnitPriceCents: priced.appliedUnitPriceCents,
      perPeriodCents: priced.perPeriodCents,
      periods: left,
    };
  }
  return {
    kind: "carries",
    id: open.id,
    listUnitPriceCents,
    appliedUnitPriceCents: priced.appliedUnitPriceCents,
    perPeriodCents: priced.perPeriodCents,
    periods: null,
  };
}

/** What the subscription bills once the change and the discount are both in. */
export function pricedAfterDiscount(
  outcome: DiscountOutcome,
  listUnitPriceCents: number,
): number {
  return "kind" in outcome && outcome.kind === "carries"
    ? outcome.appliedUnitPriceCents
    : listUnitPriceCents;
}

/** Makes `discountAfterChange`'s answer true. Called before the terms land. */
export async function settleDiscountAfterChange(
  orgId: string,
  profileId: string,
  outcome: DiscountOutcome,
  now: Date,
): Promise<void> {
  if ("error" in outcome || outcome.kind === "none") return;
  if (outcome.kind === "ends") {
    await endOpenDiscount(orgId, profileId, outcome.reason, now);
    return;
  }
  await db
    .update(subscriptionDiscounts)
    .set({
      // The price it now comes off, so expiry restores today's agreement
      // rather than the one the subscriber left.
      listUnitPriceCents: outcome.listUnitPriceCents,
      appliedUnitPriceCents: outcome.appliedUnitPriceCents,
      perPeriodCents: outcome.perPeriodCents,
      // Spent periods stay spent: three months at 20% off is three months,
      // whatever the subscriber moved onto in month two.
      periods: outcome.periods,
      appliedFrom: now,
    })
    .where(
      and(
        eq(subscriptionDiscounts.id, outcome.id),
        eq(subscriptionDiscounts.organizationId, orgId),
      ),
    );
}

/**
 * The daily sweep: put discounted invoices' story into the books, and end
 * the discounts whose periods have run out.
 *
 * Runs for the whole instance from the same nightly job as dunning, and both
 * halves are idempotent — re-running writes nothing twice.
 */
export async function runDiscounts(
  now: Date,
): Promise<{ posted: number; expired: number }> {
  const tally = { posted: 0, expired: 0 };

  /*
   * Standing discounts, plus recently ended ones: an ended discount is swept
   * a while longer in case its last invoice had not been posted when it
   * expired, then left alone — its entries are already in the books, and a
   * sweep that re-reads every discount a business ever ran grows with the
   * business's whole history instead of its month.
   */
  const horizon = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
  const discounts = await db
    .select()
    .from(subscriptionDiscounts)
    .where(
      or(
        isNull(subscriptionDiscounts.endedAt),
        gte(subscriptionDiscounts.endedAt, horizon),
      ),
    );

  for (const discount of discounts) {
    /**
     * ---- 1. The ledger's view of each discounted invoice -----------------
     *
     * The issue entry already posted income net of the discount, and it
     * balances — the discounted price was the price. What is missing is the
     * distinction the chart of accounts insists on (see `salesDiscounts` in
     * the platform ledger): a business that discounted 4,000 to earn 40,000
     * wants to see both numbers, not 36,000. So each discounted invoice gets
     * one grossing entry — Dr Sales Discounts, Cr Sales Income — which
     * leaves the P&L's bottom line alone and the trial balance at zero, and
     * makes the year's give-away a figure somebody can read.
     *
     * An invoice is a discounted one when its period started while the
     * discount stood *and* its line still bills the discounted unit price.
     * The second half is the guard: a price edited by hand between raise and
     * sweep means the invoice does not say what the discount row says, and a
     * book entry built on a guess is worse than none.
     */
    const periods = await db
      .select({
        invoice: schema.invoices,
        lineUnitPriceCents: schema.invoiceLines.unitPriceCents,
        lineQuantity: schema.invoiceLines.quantity,
      })
      .from(schema.recurringPeriods)
      .innerJoin(
        schema.invoices,
        and(
          eq(schema.recurringPeriods.invoiceId, schema.invoices.id),
          eq(
            schema.recurringPeriods.organizationId,
            schema.invoices.organizationId,
          ),
        ),
      )
      .innerJoin(
        schema.invoiceLines,
        eq(schema.invoiceLines.invoiceId, schema.invoices.id),
      )
      .where(
        and(
          eq(schema.recurringPeriods.organizationId, discount.organizationId),
          eq(schema.recurringPeriods.profileId, discount.profileId),
          gte(schema.recurringPeriods.periodStart, discount.appliedFrom),
          discount.endedAt
            ? lte(schema.recurringPeriods.periodStart, discount.endedAt)
            : undefined,
        ),
      );

    for (const period of periods) {
      if (period.lineUnitPriceCents !== discount.appliedUnitPriceCents) {
        continue;
      }
      const offCents =
        (discount.listUnitPriceCents - discount.appliedUnitPriceCents) *
        period.lineQuantity;
      if (offCents <= 0) continue;

      const source = `subscription-discount:${period.invoice.id}`;
      const postedAlready = async (on: Pick<typeof db, "select">) =>
        (
          await on
            .select({ id: schema.journalEntries.id })
            .from(schema.journalEntries)
            .where(
              and(
                eq(
                  schema.journalEntries.organizationId,
                  discount.organizationId,
                ),
                eq(schema.journalEntries.source, source),
              ),
            )
            .limit(1)
        ).length > 0;
      // Most nights most of these are done; no accounts or lock for those.
      if (await postedAlready(db)) continue;

      const [given, income] = await Promise.all([
        ensureAccount(discount.organizationId, CORE_ACCOUNTS.salesDiscounts),
        ensureAccount(discount.organizationId, CORE_ACCOUNTS.salesIncome),
      ]);
      // Converted the way the issue entry converted, so the two entries talk
      // about the same books-currency invoice.
      const off = toBaseCents(offCents, period.invoice.rateMicro);
      const lines = [
        { accountId: given, debitCents: off },
        { accountId: income, creditCents: off },
      ];

      /*
       * Claimed and posted in one commit, under a lock on the entry's source.
       *
       * "Is there an entry yet?" asked first and the entry posted after, on
       * separate connections, let two overlapping sweeps — a slow night and
       * an operator re-running it — both find none and both post: the same
       * discount grossed up twice. The second now waits for the first to
       * commit, asks again, and finds it.
       */
      const posted = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`journal-source:${discount.organizationId}:${source}`}))`,
        );
        if (await postedAlready(tx)) return false;
        try {
          await postJournalEntry(
            discount.organizationId,
            `Subscription discount on ${period.invoice.number}`,
            source,
            lines,
            period.invoice.issueDate,
            // The issue date is a day, not a moment.
            { day: true, tx },
          );
        } catch (err) {
          // An invoice issued inside a closed period is corrected in the open
          // one — the accountant's rule, and the only entry that can be made.
          // Refused before anything is written, so the transaction is clean.
          if (!(err instanceof PeriodClosedError)) throw err;
          await postJournalEntry(
            discount.organizationId,
            `Subscription discount on ${period.invoice.number}`,
            source,
            lines,
            undefined,
            { tx },
          );
        }
        return true;
      });
      if (!posted) continue;
      tally.posted += 1;
    }

    // ---- 2. A schedule that has run out stops discounting ----------------
    if (discount.endedAt || discount.periods === null) continue;
    const billed = periods.filter(
      (p) => p.lineUnitPriceCents === discount.appliedUnitPriceCents,
    ).length;
    if (billed >= discount.periods) {
      await endOpenDiscount(
        discount.organizationId,
        discount.profileId,
        "expired",
        now,
      );
      tally.expired += 1;
    }
  }

  return tally;
}

export function registerDiscounts(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** Giving a discount: one per subscription, effective from the next invoice. */
  ctx.app.post(
    "/api/subscriptions/:id/discount",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as {
        kind?: unknown;
        value?: unknown;
        periods?: unknown;
        follows?: unknown;
      };

      const [profile] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);
      if (profile.status === "cancelled") {
        return c.json({ error: "that subscription has ended" }, 409);
      }
      if (profile.unitPriceCents === null) {
        return c.json({ error: "no price was agreed to discount" }, 409);
      }

      // An offer on a plan by default; said out loud when it is the person
      // who was promised it, so a plan change does not quietly withdraw it.
      const follows =
        body.follows === undefined || body.follows === null
          ? "plan"
          : body.follows;
      if (!isDiscountFollows(follows)) {
        return c.json(
          { error: "a discount follows the plan or the customer" },
          400,
        );
      }

      const periods =
        body.periods === undefined || body.periods === null
          ? null
          : asWholeNumber(body.periods, "periods");
      if (periods !== null && (!Number.isInteger(periods) || periods < 1)) {
        return c.json(
          { error: "periods is a whole number of invoices, or blank forever" },
          400,
        );
      }

      const priced = discountedUnitPrice(
        asText(body.kind, "kind"),
        asStoredCents(body.value, "value"),
        profile.unitPriceCents,
        profile.quantity ?? 1,
      );
      if ("error" in priced) return c.json({ error: priced.error }, 400);

      const [standing] = await db
        .select({ id: subscriptionDiscounts.id })
        .from(subscriptionDiscounts)
        .where(
          and(
            eq(subscriptionDiscounts.organizationId, orgId),
            eq(subscriptionDiscounts.profileId, profile.id),
            isNull(subscriptionDiscounts.endedAt),
          ),
        )
        .limit(1);
      if (standing) {
        return c.json(
          { error: "a discount already stands — end it first" },
          409,
        );
      }

      const discount = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(subscriptionDiscounts)
          .values({
            organizationId: orgId,
            profileId: profile.id,
            kind: asText(body.kind, "kind"),
            value: asStoredCents(body.value, "value"),
            follows,
            periods,
            listUnitPriceCents: profile.unitPriceCents as number,
            appliedUnitPriceCents: priced.appliedUnitPriceCents,
            perPeriodCents: priced.perPeriodCents,
            // From the next invoice: the period already billed stays billed.
            appliedFrom: profile.nextRunAt,
          })
          .returning();
        await tx
          .update(schema.recurringProfiles)
          .set({ unitPriceCents: priced.appliedUnitPriceCents })
          .where(
            and(
              eq(schema.recurringProfiles.organizationId, orgId),
              eq(schema.recurringProfiles.id, profile.id),
            ),
          );
        return row;
      });

      return c.json({ discount }, 201);
    },
  );

  /** Taking it away again, from the next invoice. */
  ctx.app.delete(
    "/api/subscriptions/:id/discount",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [profile] = await db
        .select({ id: schema.recurringProfiles.id })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, id),
            eq(schema.recurringProfiles.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);
      const ended = await endOpenDiscount(orgId, profile.id, "removed");
      if (!ended) return c.json({ error: "no discount stands" }, 404);
      return c.json({ removed: true });
    },
  );
}
