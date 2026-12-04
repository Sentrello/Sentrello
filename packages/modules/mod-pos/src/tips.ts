import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray, isNull, schema, sql } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  moneyAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { organizationMember } from "@sentrello/db/membership";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext } from "@sentrello/module-sdk";
import { POS_ACCOUNTS } from "./adjustments";
import { postingAllowed } from "./books";
import { cannotTakeOut, holdOpenDrawer, openDrawerFor } from "./drawers";
import { type Share, splitGratuity } from "./gratuity";
import type { ModuleOnly } from "./helpers";
import {
  type Tip,
  drawerEvents,
  settings as posSettings,
  tickets,
  tipShares,
  tips,
} from "./schema";
import { shop } from "./shop-api";

/**
 * Tips: who is owed them, and paying them.
 *
 * **A tip on a card is a liability, not income.** The customer handed the
 * machine the bill plus something for the person who served them. The business
 * is holding the second part on somebody else's behalf, exactly as it holds the
 * tax, and the two sit next to each other in the chart of accounts for that
 * reason.
 *
 * Which also describes the bug this closes. `pos.card_payments.tip_cents` has
 * recorded the figure since card slips were added and nothing has ever read it
 * — so the machine took the sale *and* the tip, the books posted only the sale,
 * and the acquirer settled more into the bank every day than anything had
 * accounted for. A bank reconciliation that cannot be made to balance is one a
 * business stops attempting, and then stops noticing what else is in it.
 *
 * **Cash tips are deliberately not here.** Coins left on a table never touch
 * the business, so there is nothing to owe and nothing to post. "Keep the
 * change" is different — that money is in the drawer — but it needs a figure on
 * the cash tender and a view on whether declared table cash is the business's
 * affair at all, which is not the same answer in all four of our markets. The
 * `kind` column is there so that arrives as rows rather than as a migration of
 * every query here.
 */

/** Who the tip belongs to: the server named on the sale, else whoever took it. */
function earnedBy(
  ticket: typeof tickets.$inferSelect,
  tendering: string,
): string {
  return ticket.serverId ?? tendering;
}

/**
 * Record a tip and post what it means.
 *
 * Called from the tender, inside the work the idempotency wrapper guards, so a
 * queue draining twice does not credit somebody twice. The posting is keyed on
 * the row's own id, which exists nowhere else, so the ledger cannot double it
 * either.
 *
 * Returns nothing. A tip is not part of what the customer is told they paid for
 * the goods, and a till that folded it into the sale total would be the bug
 * again in a different column.
 */
/**
 * The shares in force for this business, and a safe answer when they are wrong.
 *
 * A setting somebody can edit is a setting somebody can break, and a pool that
 * does not total 10,000 basis points cannot be paid out — it would either lose
 * money or invent it. The answer then is all of it to whoever served, which is
 * the default arrangement and the one that owes nobody anything they did not
 * earn. Refusing the tip instead would mean a customer's card is charged and
 * the business has no record of the tip at all.
 */
async function tipSharesFor(organizationId: string) {
  const [row] = await db
    .select({ tipShares: posSettings.tipShares })
    .from(posSettings)
    .where(eq(posSettings.organizationId, organizationId))
    .limit(1);
  const shares: Share[] = row?.tipShares ?? [];
  const total = shares.reduce((n: number, s: Share) => n + s.bp, 0);
  if (shares.length === 0 || total !== 10_000) {
    return [{ to: "server" as const, bp: 10_000 }];
  }
  return shares;
}

export async function recordTip(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
  input: {
    amountCents: number;
    tendering: string;
    drawerId?: string | null;
    billPartId?: string | null;
  },
): Promise<Tip | null> {
  const amountCents = Math.trunc(input.amountCents);
  if (!Number.isFinite(amountCents) || amountCents <= 0) return null;

  const [row] = await db
    .insert(tips)
    .values({
      organizationId,
      ticketId: ticket.id,
      billPartId: input.billPartId ?? null,
      userId: earnedBy(ticket, input.tendering),
      drawerId: input.drawerId ?? null,
      kind: "charged",
      amountCents,
    })
    .returning();
  if (!row) return null;

  /*
   * Who it is owed to, by the arrangement in force at the moment it was taken.
   *
   * Written now rather than worked out later: the shares are a setting an owner
   * can change on a Tuesday, and a tip taken on Monday was shared by Monday's
   * arrangement. Recomputing it at payout would quietly restate what somebody
   * was owed.
   *
   * A pool gets no `userId` because the till does not know who was on the bar;
   * dividing a pool is a decision somebody makes at the end of a shift.
   */
  const shares = await tipSharesFor(organizationId);
  const split = splitGratuity(amountCents, shares);
  await db.insert(tipShares).values(
    split
      .filter((part) => part.cents !== 0)
      .map((part) => ({
        organizationId,
        tipId: row.id,
        paidTo: part.to,
        userId: part.to === "server" ? row.userId : null,
        amountCents: part.cents,
      })),
  );

  /*
   * Debit the same account the sale went to, credit the liability.
   *
   * The money arrived on the card transaction, so it waits where the card
   * part of the sale waits, in Payments in Transit until the processor pays
   * out. What is new is only that some of it is not ours: the credit goes to
   * Tips Payable and stays there until somebody is handed it — in notes, out
   * of the drawer, which is the one part of a tip that is Cash.
   */
  if (await postingAllowed(organizationId, ticket.sandbox)) {
    const [cash, payable] = await Promise.all([
      // A tip on a card is card money: with the processor until the payout.
      moneyAccount(organizationId, { method: "card" }),
      ensureAccount(organizationId, POS_ACCOUNTS.tipsPayable),
    ]);
    await postJournalEntry(
      organizationId,
      `Tip on ticket ${ticket.number}`,
      `pos-tip:${row.id}`,
      [
        { accountId: cash, debitCents: amountCents },
        { accountId: payable, creditCents: amountCents },
      ],
    );
  }

  return row;
}

/**
 * What is still owed, per person, oldest first.
 *
 * A tip typed into a rehearsal is recorded — the till was told a figure and a
 * till that quietly dropped one would be teaching somebody a lie — and it is not
 * money anybody is owed. So the payout list reads through the bill: a rehearsed
 * tip is practice, and asking the business to hand it over would be asking for
 * real cash out of a real drawer.
 */
export async function owedShares(
  organizationId: string,
  owner?: { userId: string } | { pool: string },
): Promise<OwedShare[]> {
  const rows = await db
    .select({
      id: tipShares.id,
      paidTo: tipShares.paidTo,
      userId: tipShares.userId,
      amountCents: tipShares.amountCents,
      takenAt: tips.takenAt,
    })
    .from(tipShares)
    .innerJoin(tips, eq(tips.id, tipShares.tipId))
    .innerJoin(tickets, eq(tickets.id, tips.ticketId))
    .where(
      and(
        eq(tipShares.organizationId, organizationId),
        isNull(tipShares.paidAt),
        eq(tickets.sandbox, false),
        ...(owner && "userId" in owner
          ? [eq(tipShares.userId, owner.userId)]
          : []),
        ...(owner && "pool" in owner
          ? [eq(tipShares.paidTo, owner.pool), isNull(tipShares.userId)]
          : []),
      ),
    )
    .orderBy(asc(tips.takenAt));
  return rows;
}

/** One unpaid division of one tip, with the day it was taken. */
export interface OwedShare {
  id: string;
  paidTo: string;
  userId: string | null;
  amountCents: number;
  takenAt: Date;
}

/** What a shift took in tips, and what of it has been handed over. */
export async function tipsForDrawer(
  organizationId: string,
  drawerId: string,
): Promise<{ takenCents: number; paidCents: number; rows: Tip[] }> {
  const rows = await db
    .select()
    .from(tips)
    .where(
      and(eq(tips.organizationId, organizationId), eq(tips.drawerId, drawerId)),
    );
  /*
   * Paid is read from `paidDrawerId`, not from this shift's own rows.
   *
   * A tip taken on Friday and handed over on Saturday left Saturday's drawer,
   * and a cash-up that counted it against Friday would make Saturday short by
   * it. The two sides of the same tip belong to two different shifts, which is
   * exactly why both columns exist.
   *
   * And it sums shares, because a share is what leaves the drawer. Summing the
   * whole tip told a cash-up that the bar's and the house's money had been
   * handed over the moment the server was paid, so the drawer read short by
   * whatever the pools were still holding.
   */
  const paid = await db
    .select({
      total: sql<number>`coalesce(sum(${tipShares.amountCents}), 0)::int`,
    })
    .from(tipShares)
    .where(
      and(
        eq(tipShares.organizationId, organizationId),
        eq(tipShares.paidDrawerId, drawerId),
      ),
    );
  return {
    takenCents: rows.reduce((n, r) => n + r.amountCents, 0),
    paidCents: paid[0]?.total ?? 0,
    rows,
  };
}

export function registerTips(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Who is owed what.
   *
   * `pos:manage` — this is a payroll figure. Somebody on a counter shift may
   * see their own, which the route answers from the session rather than from a
   * parameter: a till where a server can enumerate everybody's tips is a till
   * that publishes what the floor earned.
   */
  ctx.app.get(
    "/api/pos/tips",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const me = c.get("session").user.id;
      const all = await mayAccess(c.req.raw.headers, { pos: ["manage"] });
      /*
       * Shares, not tips.
       *
       * This summed `pos.tips.amount_cents` per server — the whole gratuity —
       * while `pos.tip_shares` held what the arrangement in force actually gave
       * them. On a business running a pool the list said a server was owed the
       * bar's, the kitchen's and the house's money as well as their own, and the
       * payout below handed it over. The shift report had always read the shares
       * and said so in its own comment; two screens, two answers, and the one
       * that moved cash was the wrong one.
       */
      const rows = await owedShares(
        organizationId,
        all ? undefined : { userId: me },
      );

      const theirs = rows.filter((r) => r.userId !== null);
      const people = [...new Set(theirs.map((r) => r.userId as string))];
      const named = people.length
        ? await db
            .select({ id: schema.user.id, name: schema.user.name })
            .from(schema.user)
            .where(inArray(schema.user.id, people))
        : [];

      /*
       * Grouped by person, because what this answers is "what do I hand over
       * and to whom" — a list of sales with tips on them is the same data
       * arranged for nobody.
       */
      const owed = people.map((id) => ({
        userId: id,
        name: named.find((u) => u.id === id)?.name ?? "somebody who has gone",
        amountCents: theirs
          .filter((r) => r.userId === id)
          .reduce((n, r) => n + r.amountCents, 0),
        count: theirs.filter((r) => r.userId === id).length,
      }));

      /*
       * And the pools, which nothing has ever shown.
       *
       * A pool share carries no `userId`, because the till does not know who was
       * on the bar — dividing one is a decision somebody makes at the end of a
       * shift. That is a reason to ask who receives it, not a reason to leave it
       * off the screen: the money is sitting in Tips Payable and the business
       * could not see that it was there.
       *
       * Only to a manager. Who earned what is a payroll figure, and so is what
       * the house kept.
       */
      const pools = all
        ? [
            ...new Set(
              rows.filter((r) => r.userId === null).map((r) => r.paidTo),
            ),
          ]
            .map((to) => ({
              pool: to,
              amountCents: rows
                .filter((r) => r.userId === null && r.paidTo === to)
                .reduce((n, r) => n + r.amountCents, 0),
              count: rows.filter((r) => r.userId === null && r.paidTo === to)
                .length,
            }))
            .sort((a, b) => b.amountCents - a.amountCents)
        : [];

      return c.json({
        owed: owed.sort((a, b) => b.amountCents - a.amountCents),
        pools,
        mine: all ? undefined : true,
      });
    },
  );

  /**
   * Hand it over.
   *
   * `pos:manage`, because this moves money out of a drawer against a liability
   * and it is the shift report's own subject. Everything owed to that person is
   * paid at once — a part payment is a thing somebody would then have to track
   * on paper, which is what this table exists to replace.
   */
  ctx.app.post(
    "/api/pos/tips/payout",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const by = c.get("session").user.id;

      /*
       * Either somebody's own shares, or a pool handed to somebody.
       *
       * A pool has no `userId` on its shares, so the person receiving it is a
       * decision rather than a lookup — `pool` says which arrangement is being
       * settled and `userId` says into whose hand. Without the pool half the
       * money stayed in Tips Payable with no route out of it at all.
       */
      const body = (await c.req.json().catch(() => ({}))) as {
        userId?: string;
        pool?: string;
      };
      const userId = asText(body.userId, "userId").trim();
      const pool = asText(body.pool, "pool").trim();
      if (!userId) return c.json({ error: "paid to whom?" }, 400);
      /*
       * A pool is paid into somebody's hand, and that hand has to be one of
       * ours: the name goes into the drawer's record as who took the cash.
       * Their own shares need no such check, because the shares themselves
       * are the lookup, and somebody who has left can still be paid them.
       */
      if (pool && !(await organizationMember(organizationId, userId))) {
        return c.json({ error: "they do not work here" }, 404);
      }

      const owing = await owedShares(
        organizationId,
        pool ? { pool } : { userId },
      );
      if (owing.length === 0) {
        return c.json(
          {
            error: pool
              ? `nothing is owed to the ${pool} pool`
              : "nothing is owed to them",
          },
          409,
        );
      }
      const amountCents = owing.reduce((n, r) => n + r.amountCents, 0);

      /*
       * Out of whichever drawer is open now, which is why a payout is a
       * manager's action at a till rather than a back-office one. Without a
       * drawer there is no box for the money to come out of, and a till that
       * recorded the liability as settled anyway would be a till that loses
       * somebody's tips.
       */
      const drawer = await openDrawerFor(organizationId, by);
      if (!drawer) return c.json({ error: "no drawer is open" }, 409);

      const now = new Date();
      const posting = await postingAllowed(organizationId, drawer.sandbox);
      const [cash, payable] = posting
        ? await Promise.all([
            ensureAccount(organizationId, CORE_ACCOUNTS.cash),
            ensureAccount(organizationId, POS_ACCOUNTS.tipsPayable),
          ])
        : [null, null];

      /*
       * The shares, not the tips they came out of: one tip can owe four
       * different people, and settling it whole is what paid the server the
       * house's money.
       *
       * Claimed by the `paid_at is null` in the statement that marks them, and
       * the money is what that statement got back. It wrote on the ids alone
       * after reading them as owed, so two payouts pressed together both found
       * the same shares, both marked them and both took the cash out: the
       * tips paid twice. One transaction, so a refused posting leaves them
       * owed rather than paid with nothing in the books.
       */
      const paid = await db.transaction(async (tx) => {
        /*
         * The drawer held open for the length of this, and the cash asked
         * about under that hold — before anything is marked paid, so a
         * refusal settles nothing. Asked of everything owed, which is never
         * less than what the claim below can get back.
         */
        if (!(await holdOpenDrawer(tx, organizationId, drawer.id))) {
          return { refused: "no drawer is open" };
        }
        const short = await cannotTakeOut(
          organizationId,
          drawer.id,
          amountCents,
          false,
          tx,
        );
        if (short) return { refused: short };

        const claimed = await tx
          .update(tipShares)
          .set({ paidAt: now, paidBy: by, paidDrawerId: drawer.id })
          .where(
            and(
              eq(tipShares.organizationId, organizationId),
              inArray(
                tipShares.id,
                owing.map((r) => r.id),
              ),
              isNull(tipShares.paidAt),
            ),
          )
          .returning({ amountCents: tipShares.amountCents });
        const cents = claimed.reduce((n, r) => n + r.amountCents, 0);
        if (cents === 0) return { cents, count: 0 };

        /*
         * Negative, like every other movement out of a drawer: the sign is the
         * record, so nothing summing these has to know what a tip payout is.
         * `kind` is its own rather than a generic payout, because this one has
         * a known account behind it and a free-text note does not.
         */
        await tx.insert(drawerEvents).values({
          organizationId,
          drawerId: drawer.id,
          kind: "tip-payout",
          amountCents: -cents,
          note: pool
            ? `The ${pool} pool, paid to ${userId}`
            : `Tips paid to ${userId}`,
          userId: by,
        });

        // Against the liability it created, so the books carry what is left.
        if (cash && payable) {
          await postJournalEntry(
            organizationId,
            "Tips paid out",
            `pos-tip-payout:${drawer.id}:${now.toISOString()}`,
            [
              { accountId: payable, debitCents: cents },
              { accountId: cash, creditCents: cents },
            ],
            undefined,
            { tx },
          );
        }
        return { cents, count: claimed.length };
      });
      if ("refused" in paid) return c.json({ error: paid.refused }, 409);
      if (paid.count === 0) {
        return c.json({ error: "those tips have just been paid" }, 409);
      }

      return c.json({ paidCents: paid.cents, count: paid.count });
    },
  );
}
