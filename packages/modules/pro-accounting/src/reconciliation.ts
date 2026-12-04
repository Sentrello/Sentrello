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
  isNull,
  lte,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { ownedAccount } from "@sentrello/db/ledger";
import { asFlag } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ProOnly, asDayOrNothing, fits } from "./helpers";

/**
 * Adding up what the bank says and refusing to accept a difference.
 *
 * Matching a statement line against an invoice says the money has been
 * recorded. It does not say the account is right. A business finds out it is
 * wrong the way every business does — a payment that never arrived, a fee
 * nobody recorded, a transaction entered twice — and the only thing that
 * catches all three is this: what the statement closed at, what the books say
 * about the same lines, and a difference of nothing.
 *
 * It is the one place in the module that will not take "close enough".
 */
export function registerReconciliation(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/reconciliations",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.bankReconciliations)
        .where(eq(schema.bankReconciliations.organizationId, orgId))
        .orderBy(desc(schema.bankReconciliations.statementDate));

      /*
       * Who signed each one off, by name.
       *
       * `completedBy` has been written since reconciliation was built and read
       * by nothing, so the list of agreed statements said what was agreed and
       * never who agreed it — which is the one fact a reconciliation is for. An
       * accountant asking why March was signed off at a figure that cannot be
       * right needs a person to ask.
       */
      const ids = [...new Set(rows.map((r) => r.completedBy).filter(Boolean))];
      const people = ids.length
        ? await db
            .select({ id: schema.user.id, name: schema.user.name })
            .from(schema.user)
            .where(inArray(schema.user.id, ids as string[]))
        : [];
      return c.json({
        reconciliations: rows.map((row) => ({
          ...row,
          completedByName: row.completedBy
            ? (people.find((p) => p.id === row.completedBy)?.name ??
              "somebody who has gone")
            : null,
        })),
      });
    },
  );

  /**
   * Starting one: the statement in front of somebody, typed in.
   *
   * Two figures from the piece of paper — the date it closes and the balance
   * it closes at — and nothing else. Everything after this is the machine
   * doing the adding up, which is the half people get wrong.
   */
  ctx.app.post(
    "/api/reconciliations",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const accountId = asText(body.accountId, "accountId");
      if (!(await ownedAccount(orgId, accountId))) {
        return c.json({ error: "that is not an account of yours" }, 404);
      }

      // The day the statement closes, and a real one: 30 February used to roll
      // into March and reconcile against a period nobody chose.
      const statementDate = asDayOrNothing(body.statementDate, "statementDate");
      if (!statementDate) {
        return c.json({ error: "the date the statement closes" }, 400);
      }

      const statementBalanceCents = body.statementBalanceCents;
      if (
        typeof statementBalanceCents !== "number" ||
        !Number.isInteger(statementBalanceCents)
      ) {
        /**
         * Negative is allowed and zero is allowed.
         *
         * An overdrawn account closes below nothing, and refusing that would
         * make the feature useless to exactly the business that needs it.
         */
        return c.json(
          { error: "the balance it closes at, in whole cents" },
          400,
        );
      }
      fits(statementBalanceCents, "statementBalanceCents");

      const openingBalanceCents = await closingBalance(
        orgId,
        accountId,
        statementDate,
      );

      /*
       * One open reconciliation per account, decided under a lock on that
       * account rather than by a read in front of the insert.
       *
       * Two people pressing Start together both found none open and both
       * started one — the exact case the refusal below exists for. The
       * opening balance is read before the transaction, because it reads on
       * its own connection and only a finished reconciliation moves it.
       */
      const reconciliation = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`reconciliation:${accountId}`}))`,
        );
        const [open] = await tx
          .select({ id: schema.bankReconciliations.id })
          .from(schema.bankReconciliations)
          .where(
            and(
              eq(schema.bankReconciliations.organizationId, orgId),
              eq(schema.bankReconciliations.accountId, accountId),
              isNull(schema.bankReconciliations.completedAt),
            ),
          )
          .limit(1);
        if (open) return null;

        const [row] = await tx
          .insert(schema.bankReconciliations)
          .values({
            organizationId: orgId,
            accountId,
            statementDate,
            statementBalanceCents,
            openingBalanceCents,
          })
          .returning();
        return row;
      });
      if (!reconciliation) {
        // Two at once on one account means two people ticking the same lines
        // and both arriving at zero, having each counted half of them.
        return c.json(
          { error: "that account already has a reconciliation on the go" },
          409,
        );
      }
      return c.json({ reconciliation }, 201);
    },
  );

  /**
   * Where it stands: what has been ticked, and what is still out.
   *
   * The figure that matters is the last one — the difference. Everything else
   * on this response exists so somebody can see why it is not zero.
   */
  ctx.app.get(
    "/api/reconciliations/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await reconciliationOf(orgId, c.req.param("id") ?? "");
      if (!found) return c.json({ error: "not found" }, 404);

      const progress = await progressOf(orgId, found);
      return c.json({ reconciliation: found, ...progress });
    },
  );

  /**
   * Ticking a line off the statement, or un-ticking it.
   *
   * Only lines on this account, only lines the statement could contain, and
   * never a line inside a reconciliation somebody has already finished — that
   * month was signed off and moving a line out of it would change a figure two
   * people agreed on.
   */
  ctx.app.post(
    "/api/reconciliations/:id/lines/:lineId",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await reconciliationOf(orgId, c.req.param("id") ?? "");
      if (!found) return c.json({ error: "not found" }, 404);
      if (found.completedAt) {
        return c.json({ error: "that reconciliation is finished" }, 409);
      }

      const lineId = c.req.param("lineId") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const cleared = asFlag(body.cleared, "cleared", true);

      const [line] = await db
        .select()
        .from(schema.bankTransactions)
        .where(
          and(
            eq(schema.bankTransactions.id, lineId),
            eq(schema.bankTransactions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!line) return c.json({ error: "not found" }, 404);
      if (line.reconciliationId && line.reconciliationId !== found.id) {
        return c.json(
          { error: "that line was settled in an earlier reconciliation" },
          409,
        );
      }
      if (line.bankAccountId && line.bankAccountId !== found.accountId) {
        return c.json(
          { error: "that line came out of a different account" },
          409,
        );
      }
      /*
       * Not while the bank still calls it provisional.
       *
       * A pending line can be withdrawn by the next sync or settle at another
       * amount, and either would change what a signed-off month cleared.
       * Un-ticking one is still allowed, so a line ticked before this rule can
       * be let go of.
       */
      if (cleared && line.pending) {
        return c.json(
          {
            error:
              "that line is still pending at the bank; tick it once the bank has posted it",
          },
          409,
        );
      }

      /*
       * Only while the line is free or already this one's, and only while this
       * reconciliation is unfinished — asked in the statement that writes, so
       * a line cannot be taken from another reconciliation or moved inside one
       * that was signed off between the checks above and here.
       */
      const moved = await db.transaction(async (tx) => {
        // Shared with other ticks, exclusive against finishing: a tick waits
        // for a finish in flight and then finds it finished.
        const [open] = await tx
          .select({ id: schema.bankReconciliations.id })
          .from(schema.bankReconciliations)
          .where(
            and(
              eq(schema.bankReconciliations.id, found.id),
              isNull(schema.bankReconciliations.completedAt),
            ),
          )
          .for("share");
        if (!open) return undefined;
        const [row] = await tx
          .update(schema.bankTransactions)
          .set({ reconciliationId: cleared ? found.id : null })
          .where(
            and(
              eq(schema.bankTransactions.id, line.id),
              eq(schema.bankTransactions.organizationId, orgId),
              or(
                isNull(schema.bankTransactions.reconciliationId),
                eq(schema.bankTransactions.reconciliationId, found.id),
              ),
              // A sync that turned it pending since the read above.
              cleared ? eq(schema.bankTransactions.pending, false) : undefined,
            ),
          )
          .returning({ id: schema.bankTransactions.id });
        return row;
      });
      if (!moved) {
        return c.json({ error: "that line is no longer yours to tick" }, 409);
      }

      return c.json({ cleared });
    },
  );

  /**
   * Finishing it, which only happens at zero.
   *
   * The refusal is the feature. Everything else in this module tries to be
   * helpful about a mistake; this one says the bank and the books do not
   * agree, by how much, and declines — because a reconciliation that can be
   * finished while it is out is a reconciliation that tells a business its
   * accounts are right when they are not.
   */
  ctx.app.post(
    "/api/reconciliations/:id/finish",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await reconciliationOf(orgId, c.req.param("id") ?? "");
      if (!found) return c.json({ error: "not found" }, 404);
      if (found.completedAt) {
        return c.json({ error: "that reconciliation is finished" }, 409);
      }

      /*
       * Added up and signed off in one commit, holding the reconciliation's
       * row, which every tick shares before it moves a line.
       *
       * The difference was read, and the finish written after: a line ticked
       * in between was signed off inside a reconciliation whose figure no
       * longer came to zero. Now a tick in flight is waited for and counted,
       * and a tick that arrives after finds it finished.
       */
      const outcome = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ id: schema.bankReconciliations.id })
          .from(schema.bankReconciliations)
          .where(
            and(
              eq(schema.bankReconciliations.id, found.id),
              eq(schema.bankReconciliations.organizationId, orgId),
              isNull(schema.bankReconciliations.completedAt),
            ),
          )
          .for("update");
        if (!locked) return { finished: true } as const;

        const progress = await progressOf(orgId, found, tx);
        if (progress.differenceCents !== 0) return { progress } as const;

        const [row] = await tx
          .update(schema.bankReconciliations)
          .set({
            completedAt: new Date(),
            completedBy: c.get("session").user.id,
          })
          .where(eq(schema.bankReconciliations.id, found.id))
          .returning();
        return { progress, done: row } as const;
      });
      if ("finished" in outcome) {
        return c.json({ error: "that reconciliation is finished" }, 409);
      }
      const { lines, differenceCents } = outcome.progress;
      if (differenceCents !== 0) {
        return c.json(
          {
            error: `the bank and your books are ${money(Math.abs(differenceCents))} apart`,
            differenceCents,
          },
          409,
        );
      }
      const done = "done" in outcome ? outcome.done : undefined;
      if (!done) {
        return c.json({ error: "that reconciliation is finished" }, 409);
      }

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "bank.reconciled",
        detail: {
          statementDate: found.statementDate.toISOString().slice(0, 10),
          statementBalanceCents: found.statementBalanceCents,
          lines: lines.filter((line) => line.cleared).length,
        },
      });

      return c.json({ reconciliation: done });
    },
  );

  /**
   * Abandoning one that was started by mistake.
   *
   * Deletes the reconciliation and lets go of every line it was holding.
   * Never a finished one: that is a month two people agreed on, and the way
   * out of a wrong figure inside it is an adjusting entry, not deleting the
   * evidence.
   */
  ctx.app.delete(
    "/api/reconciliations/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await reconciliationOf(orgId, c.req.param("id") ?? "");
      if (!found) return c.json({ error: "not found" }, 404);
      if (found.completedAt) {
        return c.json(
          { error: "a finished reconciliation is not deleted" },
          409,
        );
      }

      /*
       * Held, and asked "still unfinished" under the hold, before anything is
       * let go. Read first and deleted by id, a finish committing in between
       * was deleted anyway — a signed-off month gone and its lines free to
       * be ticked into another. Finishing takes the same row, so one waits
       * for the other and the second finds out which won.
       */
      const abandoned = await db.transaction(async (tx) => {
        const [open] = await tx
          .select({ id: schema.bankReconciliations.id })
          .from(schema.bankReconciliations)
          .where(
            and(
              eq(schema.bankReconciliations.id, found.id),
              eq(schema.bankReconciliations.organizationId, orgId),
              isNull(schema.bankReconciliations.completedAt),
            ),
          )
          .for("update");
        if (!open) return false;
        await tx
          .update(schema.bankTransactions)
          .set({ reconciliationId: null })
          .where(
            and(
              eq(schema.bankTransactions.organizationId, orgId),
              eq(schema.bankTransactions.reconciliationId, found.id),
            ),
          );
        await tx
          .delete(schema.bankReconciliations)
          .where(eq(schema.bankReconciliations.id, found.id));
        return true;
      });
      if (!abandoned) {
        return c.json(
          { error: "a finished reconciliation is not deleted" },
          409,
        );
      }
      return c.json({ ok: true });
    },
  );
}

type Reconciliation = typeof schema.bankReconciliations.$inferSelect;

interface Progress {
  lines: CandidateLine[];
  clearedCents: number;
  /**
   * Opening, plus everything ticked, against what the statement says.
   *
   * Zero or it does not finish. Worked out in one place because the screen
   * showing somebody the figure and the route refusing to finish on it have to
   * be the same arithmetic: two copies is a screen that says zero beside a
   * button that says otherwise, and the person believes the screen.
   *
   * A number rather than a boolean, because "out by 12.50" sends somebody
   * looking for a transaction of 12.50 and half the time they find it in a
   * minute.
   */
  differenceCents: number;
}

async function progressOf(
  organizationId: string,
  reconciliation: Reconciliation,
  conn: DbTx | typeof db = db,
): Promise<Progress> {
  const lines = await candidateLines(organizationId, reconciliation, conn);
  const clearedCents = lines
    .filter((line) => line.cleared)
    .reduce((sum, line) => sum + line.amountCents, 0);
  return {
    lines,
    clearedCents,
    differenceCents:
      reconciliation.openingBalanceCents +
      clearedCents -
      reconciliation.statementBalanceCents,
  };
}

async function reconciliationOf(
  organizationId: string,
  id: string,
): Promise<Reconciliation | undefined> {
  const [row] = await db
    .select()
    .from(schema.bankReconciliations)
    .where(
      and(
        eq(schema.bankReconciliations.id, id),
        eq(schema.bankReconciliations.organizationId, organizationId),
      ),
    )
    .limit(1);
  return row;
}

/**
 * What the last finished reconciliation of this account closed at.
 *
 * Before this statement's date, not simply the newest: a business reconciling
 * March in May needs February's figure, and handing it April's would put it
 * two months out with no way to see why.
 */
async function closingBalance(
  organizationId: string,
  accountId: string,
  before: Date,
): Promise<number> {
  const [previous] = await db
    .select({ balance: schema.bankReconciliations.statementBalanceCents })
    .from(schema.bankReconciliations)
    .where(
      and(
        eq(schema.bankReconciliations.organizationId, organizationId),
        eq(schema.bankReconciliations.accountId, accountId),
        lte(schema.bankReconciliations.statementDate, before),
      ),
    )
    .orderBy(desc(schema.bankReconciliations.statementDate))
    .limit(1);
  return previous?.balance ?? 0;
}

interface CandidateLine {
  id: string;
  date: Date;
  description: string | null;
  amountCents: number;
  cleared: boolean;
  /** Whether the ledger has this line posted at all. */
  posted: boolean;
  /** Whether the bank still calls it provisional, and so not tickable. */
  pending: boolean;
}

/**
 * Everything this statement could plausibly contain.
 *
 * Lines on this account, up to the statement's date, that no earlier
 * reconciliation has settled. Lines dated after it are deliberately absent:
 * they are on next month's statement, and offering them is offering somebody a
 * way to make the difference come to zero with a transaction the bank has not
 * told them about yet.
 */
async function candidateLines(
  organizationId: string,
  reconciliation: Reconciliation,
  conn: DbTx | typeof db = db,
): Promise<CandidateLine[]> {
  const rows = await conn
    .select({
      id: schema.bankTransactions.id,
      date: schema.bankTransactions.date,
      description: schema.bankTransactions.description,
      amountCents: schema.bankTransactions.amountCents,
      reconciliationId: schema.bankTransactions.reconciliationId,
      matchedEntryId: schema.bankTransactions.matchedEntryId,
      pending: schema.bankTransactions.pending,
    })
    .from(schema.bankTransactions)
    .where(
      and(
        eq(schema.bankTransactions.organizationId, organizationId),
        lte(
          schema.bankTransactions.date,
          endOfDay(reconciliation.statementDate),
        ),
        // A line that names a different account is not on this statement. One
        // that names none is from an upload that did not say, and a business
        // with a single bank account has nothing else it could be.
        or(
          isNull(schema.bankTransactions.bankAccountId),
          eq(schema.bankTransactions.bankAccountId, reconciliation.accountId),
        ),
        // Settled in an earlier month, and not up for ticking again. Filtered
        // here rather than after reading: a year of settled statements was
        // read whole on every tick to be thrown away.
        or(
          isNull(schema.bankTransactions.reconciliationId),
          eq(schema.bankTransactions.reconciliationId, reconciliation.id),
        ),
      ),
    )
    .orderBy(schema.bankTransactions.date);

  return rows.map((row) => ({
    id: row.id,
    date: row.date,
    description: row.description,
    amountCents: row.amountCents,
    cleared: row.reconciliationId === reconciliation.id,
    posted: Boolean(row.matchedEntryId),
    pending: row.pending,
  }));
}

/** The last instant of a day, so a statement's own date is included. */
function endOfDay(date: Date): Date {
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}

/** A difference, said the way somebody would say it out loud. */
function money(cents: number): string {
  return (cents / 100).toFixed(2);
}
