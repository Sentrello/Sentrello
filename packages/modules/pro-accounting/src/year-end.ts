import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  db,
  desc,
  eq,
  inArray,
  like,
  schema,
  sql,
} from "@sentrello/db";
import { dayOf } from "@sentrello/db/day";
import {
  ensureAccount,
  ledgerTotals,
  postJournalEntry,
  totalsByAccount,
} from "@sentrello/db/ledger";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { dayFrom } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/**
 * Where a lifetime of profit ends up.
 *
 * Created on the first close rather than shipped in the standard chart: a
 * business that never closes a year never needs it, and an equity account with
 * nothing in it is one more line on a balance sheet nobody can explain.
 */
const RETAINED_EARNINGS = {
  code: "3200",
  name: "Retained Earnings",
  type: "equity",
} as const;

/**
 * Drawing a line under a year.
 *
 * Until this exists, "retained earnings" on the balance sheet is a figure
 * worked out on the spot — every penny of profit the business has ever made,
 * recomputed on every request. That is right, and it is also why a profit and
 * loss for this year has to be read by subtracting last year's from the total,
 * and why nothing in the books ever says a year is finished.
 *
 * Closing a year posts one entry that empties every income and expense account
 * into equity. Afterwards the profit and loss for the new year starts at zero
 * because its accounts do, the balance sheet still balances because the entry
 * balances, and what the business has kept over its lifetime is a real account
 * with a real balance rather than a subtraction.
 *
 * **It is an entry, not a flag.** A closed year that is a boolean somewhere is
 * a year whose figures can still move underneath it; a closed year that is a
 * journal entry moves the figures, and can be reversed if the accountant comes
 * back with a change.
 */
export function registerYearEnd(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/year-end",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const closes = await db
        .select()
        .from(schema.journalEntries)
        .where(
          and(
            eq(schema.journalEntries.organizationId, orgId),
            like(schema.journalEntries.source, "year-end:%"),
          ),
        )
        .orderBy(desc(schema.journalEntries.postedAt));

      // A reopened year is not a closed year, however many entries it has.
      const open = await closedYears(orgId);
      const years = [...open].sort();

      return c.json({
        closes: closes
          .filter((entry) =>
            open.has((entry.source ?? "").slice("year-end:".length)),
          )
          .map((entry) => ({
            id: entry.id,
            endsOn: (entry.source ?? "").slice("year-end:".length),
            postedAt: entry.postedAt,
            memo: entry.memo,
          })),
        /**
         * The last day already closed, so a screen can offer the next year
         * rather than asking somebody to remember.
         */
        lastClosedOn: years[years.length - 1] ?? null,
      });
    },
  );

  /**
   * What closing this year would do, before it does it.
   *
   * The figure that ends up in equity is the one an accountant checks against
   * their own working, and finding out by posting is the wrong order.
   */
  ctx.app.post(
    "/api/year-end/preview",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const closing = await plan(orgId, body.endsOn);
      if ("error" in closing) return c.json({ error: closing.error }, 400);
      return c.json({
        endsOn: closing.endsOn,
        income: closing.income,
        expenses: closing.expenses,
        retainedCents: closing.retainedCents,
      });
    },
  );

  ctx.app.post(
    "/api/year-end/close",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /**
       * Asked first, before anything is worked out.
       *
       * A year already closed has nothing left in it and ends after the last
       * close, so planning it first answers "that is before the last year you
       * closed" — which is true, unhelpful, and not the reason.
       */
      const endsOn = asText(body.endsOn, "endsOn");
      if (await closedYears(orgId).then((years) => years.has(endsOn))) {
        // Twice would empty accounts that are already empty and double what
        // equity says the business has kept.
        return c.json({ error: "that year is already closed" }, 409);
      }

      const closing = await plan(orgId, body.endsOn);
      if ("error" in closing) return c.json({ error: closing.error }, 400);

      const source = `year-end:${closing.endsOn}`;

      if (closing.lines.length === 0) {
        return c.json({ error: "there is nothing in that year to close" }, 400);
      }

      const retained = await ensureAccount(orgId, RETAINED_EARNINGS);

      /**
       * Every income and expense account, emptied into equity.
       *
       * An income account carries a credit balance, so it is debited to
       * nothing; an expense account is credited to nothing; and the difference
       * — the year's profit or loss — is what equity gains or gives up.
       */
      /*
       * One close per business at a time, asked again under the lock.
       *
       * The "already closed" check above is a read, and the entry and the lock
       * were written after it: two presses of Close both passed it, both
       * emptied the year into equity, and Retained Earnings held the year's
       * profit twice. The second request now waits, then finds the year
       * closed.
       */
      const entry = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`year-end:${orgId}`}))`,
        );
        if ((await closedYears(orgId, { tx })).has(closing.endsOn)) {
          return null;
        }
        /*
         * The lock that stood before this close, written into the closing
         * entry's memo so a reopen can put it back.
         *
         * The close moves the lock to the year end, and a business locked
         * through September for its third-quarter return had that date kept
         * nowhere: reopening put the lock back to the last year still closed,
         * or to nothing, and three filed quarters were open to posting.
         * Journal entries are never edited, so the memo is a record that
         * cannot drift.
         *
         * Known limit: a memo rather than a column. The ledger's tables live
         * in the public schema's migration chain and this bundle keeps none of
         * its own, so a column would be a change there. `priorLock` is the one
         * reader, and a close written before this has no such sentence and
         * reopens to the last year still closed, as it always did.
         */
        const [before] = await tx
          .select({ closedThrough: schema.ledgerSettings.closedThrough })
          .from(schema.ledgerSettings)
          .where(eq(schema.ledgerSettings.organizationId, orgId))
          .limit(1);
        const priorDay = before?.closedThrough
          ? dayOf(before.closedThrough).toISOString().slice(0, 10)
          : null;
        const posted = await postJournalEntry(
          orgId,
          priorDay
            ? `Closed the year to ${closing.endsOn}. ${LOCKED_BEFORE}${priorDay}.`
            : `Closed the year to ${closing.endsOn}`,
          source,
          [
            ...closing.lines,
            closing.retainedCents >= 0
              ? { accountId: retained, creditCents: closing.retainedCents }
              : { accountId: retained, debitCents: -closing.retainedCents },
          ],
          // The year's last day, as a day: inside the year it closes wherever
          // the business is. Its last instant in UTC, 23:59:59Z, is already the
          // first of the next year east of Greenwich.
          yearEndDay(closing.endsOn),
          { tx, day: true },
        );

        /**
         * And the year is locked. Always, with no way to ask otherwise.
         *
         * A year closed into equity whose months can still be posted into is a
         * balance sheet that stops balancing the moment anybody does — the
         * closing entry emptied accounts that then quietly refill.
         *
         * This used to read `if (body.lock !== false)`, an escape hatch into
         * exactly the state the paragraph above describes as broken. No screen
         * ever sent it, which is the only reason no set of books ended up there;
         * a route that accepts an argument for its own worst outcome is one
         * request away from producing it. The lock can still be lifted
         * deliberately through the ledger's own closed-through setting, which is
         * a decision somebody makes rather than a flag on a different action.
         */
        await tx
          .insert(schema.ledgerSettings)
          .values({
            organizationId: orgId,
            closedThrough: dayFrom(closing.endsOn),
          })
          .onConflictDoUpdate({
            target: schema.ledgerSettings.organizationId,
            set: {
              closedThrough: dayFrom(closing.endsOn),
              updatedAt: new Date(),
            },
          });
        return posted;
      });
      if (!entry) {
        return c.json({ error: "that year is already closed" }, 409);
      }

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "year.closed",
        detail: {
          endsOn: closing.endsOn,
          retainedCents: closing.retainedCents,
          accounts: closing.lines.length,
        },
      });

      return c.json(
        {
          entryId: entry.id,
          endsOn: closing.endsOn,
          retainedCents: closing.retainedCents,
        },
        201,
      );
    },
  );

  /**
   * Reopening a year the accountant came back about.
   *
   * By reversal, like everything else. Deleting the closing entry would leave
   * a balance sheet that had been printed and signed disagreeing with the
   * books it came from, and nothing to explain the difference.
   */
  ctx.app.post(
    "/api/year-end/reopen",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const endsOn = asText(body.endsOn, "endsOn");
      if (!dayFrom(endsOn)) return c.json({ error: "which year end" }, 400);

      /**
       * Off, reversed, and back on — in one commit.
       *
       * The lock has to come off first: the reversal is dated inside the year
       * it reopens, and the lock that year's close set would refuse it, making
       * a year that could be closed and never reopened.
       *
       * All three were separate commits until the closed-period check learned
       * to read on a caller's transaction. That left a real hole: a failure
       * between the unlock and the relock left a business's closed year open
       * to posting, silently, with nothing on any screen saying so. A closed
       * period is a control an auditor asks about — it must not come off by
       * accident, and it must not stay off because a reversal threw.
       */
      const reopened = await db.transaction(async (tx) => {
        // The same lock as closing, and the same question asked under it:
        // reopened twice at once put the year's profit back twice.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`year-end:${orgId}`}))`,
        );
        if (!(await closedYears(orgId, { tx })).has(endsOn)) return false;
        const standing = await standingClose(tx, orgId, endsOn);
        if (!standing) return false;
        const { lines } = standing;

        /*
         * Not past a lock somebody set after the close. The lock comes off
         * below and goes back only as far as the last year still closed, so a
         * business locked through March after filing its first quarter had
         * that quarter open to posting the moment it reopened the year
         * before. Moving a lock is a decision made through the ledger's own
         * setting; this asks for it rather than making it.
         */
        const [lock] = await tx
          .select({ closedThrough: schema.ledgerSettings.closedThrough })
          .from(schema.ledgerSettings)
          .where(eq(schema.ledgerSettings.organizationId, orgId))
          .limit(1);
        const yearEnd = dayFrom(endsOn);
        if (
          lock?.closedThrough &&
          yearEnd &&
          dayOf(lock.closedThrough).getTime() > dayOf(yearEnd).getTime()
        ) {
          return "locked" as const;
        }

        await tx
          .update(schema.ledgerSettings)
          .set({ closedThrough: null, updatedAt: new Date() })
          .where(eq(schema.ledgerSettings.organizationId, orgId));

        await postJournalEntry(
          orgId,
          `Reopened the year to ${endsOn}`,
          `year-end-reopened:${endsOn}`,
          lines.map((line) => ({
            accountId: line.accountId,
            debitCents: line.creditCents,
            creditCents: line.debitCents,
          })),
          yearEndDay(endsOn),
          { tx, day: true },
        );

        /**
         * And back on, as far as the year before it.
         *
         * Taking the lock off was the whole of what this used to do, so a
         * business that had closed two years and reopened the later one had
         * the earlier one open to posting again with nothing on any screen
         * saying so. That year's accounts had already been emptied into
         * equity, so anything posted into it refills them and the balance
         * sheet somebody signed stops agreeing with the books — the one
         * outcome closing a year exists to prevent, reached through the door
         * beside it.
         *
         * On `tx`, and that is the whole point of the argument. This reads the
         * reversal that was posted three statements ago to know which years
         * are still closed; on its own connection it would not see it, would
         * count the year being reopened as closed still, and would relock to
         * the very date it was asked to lift. The year would come back locked
         * and the business would be told it had been reopened.
         *
         * And never short of the lock that stood before this year was
         * closed, which its closing entry remembers: a business locked
         * through September before closing December gets September back,
         * not the year before or nothing.
         *
         * Null only when nothing is closed any more and nothing was locked
         * before, which is the state the lock had before the first close.
         */
        const stillClosed = [...(await closedYears(orgId, { tx }))].sort();
        const last = stillClosed[stillClosed.length - 1];
        const restored = [last, priorLock(standing.memo)]
          .filter((day): day is string => Boolean(day))
          .sort()
          .pop();
        await tx
          .update(schema.ledgerSettings)
          .set({
            closedThrough: restored ? dayFrom(restored) : null,
            updatedAt: new Date(),
          })
          .where(eq(schema.ledgerSettings.organizationId, orgId));
        return true;
      });
      if (reopened === "locked") {
        return c.json(
          {
            error:
              "the books are locked past this year end — bring the lock back to it first",
          },
          409,
        );
      }
      if (!reopened) return c.json({ error: "that year is not closed" }, 404);

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "year.reopened",
        detail: { endsOn },
      });

      return c.json({ ok: true });
    },
  );
}

/**
 * The lines of the close a reopen undoes: the one no reopening has undone yet.
 *
 * A year closed, reopened and closed again has two entries sourced
 * `year-end:<day>`, and journal entries carry nothing that orders them. Picking
 * one with `limit(1)` reversed whichever the heap returned first — usually the
 * first close, so the second reopen undid figures that had already been undone
 * and left the second close standing in equity. Each reopening mirrors exactly
 * one close line for line, so they are paired off, and what is left unpaired
 * is the close that stands. Two closes with the same figures are the same
 * reversal, so which of them is left does not matter.
 */
async function standingClose(
  tx: DbTx,
  organizationId: string,
  endsOn: string,
): Promise<{
  memo: string | null;
  lines: (typeof schema.journalLines.$inferSelect)[];
} | null> {
  const entries = await tx
    .select({
      id: schema.journalEntries.id,
      source: schema.journalEntries.source,
      memo: schema.journalEntries.memo,
    })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, organizationId),
        inArray(schema.journalEntries.source, [
          `year-end:${endsOn}`,
          `year-end-reopened:${endsOn}`,
        ]),
      ),
    );
  if (entries.length === 0) return null;
  const lines = await tx
    .select()
    .from(schema.journalLines)
    .where(
      inArray(
        schema.journalLines.entryId,
        entries.map((e) => e.id),
      ),
    );
  /** One entry's lines as a comparable key, debits and credits swapped on request. */
  const shape = (entryId: string, mirrored: boolean) =>
    lines
      .filter((l) => l.entryId === entryId)
      .map((l) =>
        mirrored
          ? `${l.accountId}:${l.creditCents}:${l.debitCents}`
          : `${l.accountId}:${l.debitCents}:${l.creditCents}`,
      )
      .sort()
      .join("|");

  const closes = entries.filter((e) => e.source === `year-end:${endsOn}`);
  for (const reopen of entries.filter(
    (e) => e.source !== `year-end:${endsOn}`,
  )) {
    const undone = shape(reopen.id, true);
    const at = closes.findIndex((close) => shape(close.id, false) === undone);
    if (at >= 0) closes.splice(at, 1);
  }
  const standing = closes[0];
  return standing
    ? {
        memo: standing.memo,
        lines: lines.filter((l) => l.entryId === standing.id),
      }
    : null;
}

/** How a closing entry's memo says what the books were locked through. */
const LOCKED_BEFORE = "The books had been locked through ";

/** The lock a close remembered in its memo, as a plain day, if it did. */
function priorLock(memo: string | null): string | null {
  const day = memo?.split(LOCKED_BEFORE)[1]?.slice(0, 10) ?? "";
  return dayFrom(day) ? day : null;
}

/**
 * The years actually closed right now.
 *
 * A close that has been reopened does not count. Its entry is still in the
 * books beside its reversal — which is the point of reversing rather than
 * deleting — so reading the closes alone would say a reopened year is closed,
 * refuse to close it again, and start the next year from a line nobody drew.
 */
async function closedYears(
  organizationId: string,
  options: { tx?: DbTx } = {},
): Promise<Set<string>> {
  const entries = await (options.tx ?? db)
    .select({ source: schema.journalEntries.source })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, organizationId),
        like(schema.journalEntries.source, "year-end%"),
      ),
    );

  /*
   * Counted, not collected. A year closed, reopened and closed again has two
   * closes and one reopening and is closed; as two sets it read as open, so
   * it could be closed again and its profit put into equity a second time.
   */
  const net = new Map<string, number>();
  for (const entry of entries) {
    const source = entry.source ?? "";
    if (source.startsWith("year-end-reopened:")) {
      const year = source.slice("year-end-reopened:".length);
      net.set(year, (net.get(year) ?? 0) - 1);
    } else if (source.startsWith("year-end:")) {
      const year = source.slice("year-end:".length);
      net.set(year, (net.get(year) ?? 0) + 1);
    }
  }
  return new Set([...net].filter(([, n]) => n > 0).map(([year]) => year));
}

interface Closing {
  endsOn: string;
  income: {
    accountId: string;
    code: string;
    name: string;
    balanceCents: number;
  }[];
  expenses: {
    accountId: string;
    code: string;
    name: string;
    balanceCents: number;
  }[];
  /** What equity gains — negative for a year that lost money. */
  retainedCents: number;
  lines: { accountId: string; debitCents?: number; creditCents?: number }[];
}

/**
 * What closing a year comes to, worked out once.
 *
 * The preview and the close read the same function, because a preview that
 * disagrees with what then happens is worse than no preview: an accountant
 * checks the figure, presses the button, and gets a different one.
 */
async function plan(
  organizationId: string,
  endsOnRaw: unknown,
): Promise<Closing | { error: string }> {
  const endsOn = asTextOrNothing(endsOnRaw, "endsOn") ?? "";
  const day = dayFrom(endsOn);
  if (!day) return { error: "the last day of the year, as 2026-12-31" };

  /**
   * Everything since the last close, up to this year end.
   *
   * From the day after the previous year end, so a business closing its
   * second year does not sweep its first year's profit into equity twice.
   */
  const years = [...(await closedYears(organizationId))].sort();
  const lastEnd =
    years.length > 0 ? dayFrom(years[years.length - 1] ?? "") : null;
  const from = lastEnd
    ? new Date(lastEnd.getTime() + 24 * 60 * 60 * 1000)
    : undefined;

  const to = endOfDay(endsOn);
  if (from && from > to) {
    return { error: "that year end is before the last one you closed" };
  }

  const rows = await ledgerTotals(organizationId, { from, to });
  const income = totalsByAccount(rows, "income");
  const expenses = totalsByAccount(rows, "expense");

  /**
   * Emptied in the direction each account is read.
   *
   * `totalsByAccount` already reports income as a positive credit balance and
   * expenses as a positive debit balance, so closing one is the other side of
   * the same figure. A balance that is already zero contributes no line — an
   * entry full of zeroes is noise in the journal for ever.
   */
  const lines = [
    ...income
      .filter((account) => account.balanceCents !== 0)
      .map((account) =>
        account.balanceCents > 0
          ? { accountId: account.accountId, debitCents: account.balanceCents }
          : {
              accountId: account.accountId,
              creditCents: -account.balanceCents,
            },
      ),
    ...expenses
      .filter((account) => account.balanceCents !== 0)
      .map((account) =>
        account.balanceCents > 0
          ? { accountId: account.accountId, creditCents: account.balanceCents }
          : { accountId: account.accountId, debitCents: -account.balanceCents },
      ),
  ];

  const retainedCents =
    income.reduce((sum, a) => sum + a.balanceCents, 0) -
    expenses.reduce((sum, a) => sum + a.balanceCents, 0);

  return { endsOn, income, expenses, retainedCents, lines };
}

/** The year's last day, as every day is stored: its midnight UTC. */
function yearEndDay(endsOn: string): Date {
  return new Date(`${endsOn}T00:00:00.000Z`);
}

/** The last instant of a day, the bound the year's balances are read to. */
function endOfDay(endsOn: string): Date {
  return new Date(`${endsOn}T23:59:59.000Z`);
}
