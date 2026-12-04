import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNull, sql } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import {
  CORE_ACCOUNTS,
  bankAccountFor,
  ensureAccount,
  ownedAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { centsFromDriver, sumCents } from "@sentrello/db/money";
import {
  RequestFieldError,
  asFlag,
  asIdOrNothing,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ProOnly, asDayOrNothing, asStoredWhole, fits } from "./helpers";
import { jobMoney, priceMinutes, unbilledHour } from "./money";
import { isUuid, ownedMember, ownedProject } from "./projects";
import {
  budget,
  budgetLine,
  costEntry,
  costType,
  project,
  timeEntry,
} from "./schema";
import { rateFor } from "./settings";
import { ownedTask } from "./tasks";

/**
 * What the job was supposed to cost, and what it is costing.
 *
 * The half of this module that touches money the business's accountant will
 * see. Two rules hold throughout: every figure is integer cents, and anything
 * that reaches the books goes through `postJournalEntry` — which throws on an
 * unbalanced entry rather than writing one.
 *
 * The connection worth having is `classId`. A cost posted with the project's
 * accounting class appears in a profit and loss filtered to that class, so
 * "did the kitchen job make money" is answered by the ledger the business
 * already files from, and not by a second set of figures this module keeps.
 */
/**
 * What a job was meant to cost, and what it has cost so far.
 *
 * One query pair, used by the money report and by the moment a cost is
 * recorded, so the figure that warns somebody and the figure on the report
 * cannot disagree. Two implementations of "is this job over budget" is how a
 * screen says one thing and a report says another about the same job.
 *
 * Planned is the sum of every budget on the job — a build is budgeted in
 * phases and each is its own plan. Actual is what the ledger has: hours at
 * their cost rate, plus everything bought.
 */
export { jobMoney, jobMoneyMany } from "./money";
export type { JobMoney } from "./money";

type PricedLine = {
  kind: string;
  userId: string | null;
  costTypeId: string | null;
  quantity: number;
  amountCents: number;
};

/**
 * Turning what somebody typed into what it costs.
 *
 * Shared by saving a budget and by correcting one, because they are the same
 * act: the server prices every line from the rate card and the cost types, and
 * a budget priced in the browser would disagree with the ledger the moment a
 * rate changed. Two copies of this would be two answers to "what is this job
 * planned at".
 *
 * Returns a message rather than throwing, so each route can answer with its own
 * status code and neither has to guess what went wrong.
 */
async function priceBudget(
  orgId: string,
  body: Record<string, unknown>,
): Promise<
  { error: string } | { name: string; pricedOn: string; priced: PricedLine[] }
> {
  const name = asText(body.name, "name", "Budget").trim() || "Budget";
  // The business's day when nothing was given, not the server's. A budget
  // priced "today" in Los Angeles was stamped tomorrow for seven hours a day.
  const pricedOn =
    asDayOrNothing(body.pricedOn, "pricedOn") ??
    dayIn(new Date(), await timezoneFor(orgId))
      .toISOString()
      .slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pricedOn)) {
    return { error: "when was this priced?" };
  }

  // A list of lines, each an object, or a refusal naming it: `lines: {}` was
  // an empty budget and `lines: [null]` a 500.
  const lines = body.lines ?? [];
  if (!Array.isArray(lines)) {
    throw new RequestFieldError("lines", "lines has to be a list");
  }
  const priced: PricedLine[] = [];

  for (const [i, raw] of (lines as Record<string, unknown>[]).entries()) {
    // Each read or refused by name: `Number([])` was a quantity of nought and
    // `String({})` a kind nobody offered.
    const at = `lines[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RequestFieldError(at, `${at} has to be a line`);
    }
    const kind = asTextOrNothing(raw.kind, `${at}.kind`) ?? "";
    const quantity = asStoredWhole(raw.quantity, `${at}.quantity`, 0);
    if (quantity <= 0) {
      return { error: "every line needs a quantity" };
    }

    if (kind === "labour") {
      /**
       * Whose hours. `*` is the business default rate and is not a person;
       * anything else has to be somebody who works here, or the plan sets
       * money aside for a stranger.
       */
      const asked = asTextOrNothing(raw.userId, `${at}.userId`) ?? "*";
      const userId =
        asked === "*" ? "*" : await ownedMember(orgId, asked, `${at}.userId`);
      if (!userId) return { error: "nobody here has that id" };
      /**
       * Priced at the rate in force on the budget's own date.
       *
       * Not today's rate. Re-opening last year's budget must not silently
       * reprice it and show a variance that never happened — which is the
       * reason `pricedOn` is stored at all.
       */
      const rate = await rateFor(orgId, userId, pricedOn);
      /**
       * A labour line nobody has a rate for is refused, not priced at nought.
       *
       * `rateFor` answers nought when neither the person nor the business
       * default has a rate by that date, and nought planned is indistinguishable
       * from a plan of nought: `jobMoney` treats an unbudgeted job as one that
       * cannot go over, so the warning this module exists to give is switched
       * off for the rest of the job's life by a budget somebody thought they
       * had set.
       *
       * Logging an hour still prices at nought in the same situation, and
       * deliberately: a timesheet must never be refused because the office has
       * not filled in a rate card. A budget is the opposite act — somebody sat
       * down to plan — and it has a rate card to consult or it has nothing.
       */
      if (!rate.costCents) {
        return {
          error:
            asked === "*"
              ? `there is no hourly rate in force on ${pricedOn} — set one before budgeting labour`
              : `there is no hourly rate for that person on ${pricedOn} — set one before budgeting their time`,
        };
      }
      priced.push({
        kind,
        userId,
        costTypeId: null,
        quantity,
        amountCents: priceMinutes(rate.costCents, quantity, `${at}.quantity`),
      });
    } else if (kind === "units") {
      const costTypeId = asIdOrNothing(raw.costTypeId, `${at}.costTypeId`);
      if (!costTypeId) return { error: "unknown cost type" };
      const [type] = await db
        .select()
        .from(costType)
        .where(
          and(eq(costType.id, costTypeId), eq(costType.organizationId, orgId)),
        )
        .limit(1);
      if (!type) return { error: "unknown cost type" };
      priced.push({
        kind,
        userId: null,
        costTypeId: type.id,
        quantity,
        amountCents: fits(
          Math.round((type.unitCostCents * quantity) / 1000),
          `${at}.quantity`,
        ),
      });
    } else {
      return { error: "a line is labour or units" };
    }
  }

  return { name, pricedOn, priced };
}

/**
 * Writing a priced budget and its lines. One place, so both routes agree.
 *
 * Typed by what it uses rather than as `typeof db`, so a transaction satisfies
 * it too. A transaction is not a database handle — it has no `$client` — and
 * casting one to the other to make the types quiet would have been a lie the
 * compiler was right to reject.
 */
async function writeBudget(
  tx: Pick<typeof db, "insert">,
  orgId: string,
  projectId: string,
  plan: { name: string; pricedOn: string; priced: PricedLine[] },
) {
  const [made] = await tx
    .insert(budget)
    .values({
      organizationId: orgId,
      projectId,
      name: plan.name,
      pricedOn: plan.pricedOn,
      // Each line fitting is not the budget fitting: ten lines just under
      // the ceiling are a total ten times over it.
      plannedLabourCents: fits(
        plan.priced
          .filter((l) => l.kind === "labour")
          .reduce((n, l) => n + l.amountCents, 0),
        "lines",
      ),
      plannedUnitCents: fits(
        plan.priced
          .filter((l) => l.kind === "units")
          .reduce((n, l) => n + l.amountCents, 0),
        "lines",
      ),
    })
    .returning();
  if (!made) return null;

  if (plan.priced.length) {
    await tx.insert(budgetLine).values(
      plan.priced.map((l) => ({
        organizationId: orgId,
        budgetId: made.id,
        kind: l.kind,
        userId: l.userId,
        costTypeId: l.costTypeId,
        quantity: l.quantity,
        amountCents: l.amountCents,
      })),
    );
  }
  return made;
}

/** Removing a budget and the lines under it. Lines first: an orphan line is a
 * row nothing will ever read and nothing will ever delete. */
async function eraseBudget(
  tx: Pick<typeof db, "delete">,
  orgId: string,
  budgetId: string,
) {
  await tx
    .delete(budgetLine)
    .where(
      and(
        eq(budgetLine.organizationId, orgId),
        eq(budgetLine.budgetId, budgetId),
      ),
    );
  await tx
    .delete(budget)
    .where(and(eq(budget.organizationId, orgId), eq(budget.id, budgetId)));
}

export function registerBudgets(ctx: ModuleContext, proOnly: ProOnly) {
  // --- what a business buys that is not somebody's time ----------------------

  ctx.app.get(
    "/api/projects/cost-types",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(costType)
        .where(
          and(
            eq(costType.organizationId, orgId),
            ...(c.req.query("archived") === "yes"
              ? []
              : [isNull(costType.archivedAt)]),
          ),
        )
        .orderBy(costType.name);
      return c.json({ costTypes: rows });
    },
  );

  ctx.app.post(
    "/api/projects/cost-types",
    requireSession(),
    requirePermission({ projects: ["budget"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "give the cost type a name" }, 400);

      const unitCostCents = asStoredWhole(
        body.unitCostCents,
        "unitCostCents",
        0,
      );
      const unitChargeCents = asStoredWhole(
        body.unitChargeCents,
        "unitChargeCents",
        0,
      );
      for (const [what, value] of [
        ["cost", unitCostCents],
        ["charge", unitChargeCents],
      ] as const) {
        if (!Number.isInteger(value) || value < 0) {
          return c.json(
            { error: `the ${what} per unit must be a whole number of cents` },
            400,
          );
        }
      }

      // Where it lands in the books. Defaulted rather than required: a
      // business that has not thought about its chart should still be able
      // to record a skip hire. But a named account has to be this
      // organization's own — costs post to it.
      const accountId = asIdOrNothing(body.accountId, "accountId");
      // And not an archived one: every cost recorded against the type posts
      // to it from now on.
      if (accountId && !(await ownedAccount(orgId, accountId, {}))) {
        return c.json({ error: "that is not an account of yours" }, 404);
      }

      const [row] = await db
        .insert(costType)
        .values({
          organizationId: orgId,
          name,
          unit: asText(body.unit, "unit", "unit").trim() || "unit",
          unitCostCents,
          unitChargeCents,
          accountId,
        })
        .returning();
      return c.json({ costType: row }, 201);
    },
  );

  // --- what was actually spent ----------------------------------------------

  /**
   * Something bought for a job, posted to the books as it is recorded.
   *
   * Not a number on a screen. The entry debits whatever the cost type is
   * mapped to — carrying the project's accounting class, which is the whole
   * point — and credits Cash, because the money has left. If the ledger
   * refuses it, nothing is written here either: a cost row without a journal
   * entry behind it is money that appears on this screen and in no report,
   * which is the worst kind of wrong because it looks recorded.
   */
  ctx.app.post(
    "/api/projects/costs",
    requireSession(),
    requirePermission({ projects: ["log-time"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;

      const spentOn = asText(body.spentOn, "spentOn");
      /*
       * A real day, not merely a plausible one.
       *
       * The shape test alone let `2026-02-30` through, and `new Date` does not
       * refuse it — it rolls it on to 2 March. So the entry posted into the
       * wrong month and the `date` column then refused the row, which is a
       * 500 on something somebody typed. Round-tripping is the whole check:
       * a date that comes back as a different day was never that day.
       */
      const spentAt = new Date(`${spentOn}T12:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(spentOn) ||
        Number.isNaN(spentAt.getTime()) ||
        spentAt.toISOString().slice(0, 10) !== spentOn
      ) {
        return c.json({ error: "which day was this spent?" }, 400);
      }

      const unitsMilli = asStoredWhole(body.unitsMilli, "unitsMilli");
      if (!Number.isInteger(unitsMilli) || unitsMilli === 0) {
        return c.json(
          { error: "how many? in thousandths, so half a day is 500" },
          400,
        );
      }

      const costTypeId = asIdOrNothing(body.costTypeId, "costTypeId");
      if (!costTypeId) return c.json({ error: "unknown cost type" }, 400);
      const [type] = await db
        .select()
        .from(costType)
        .where(
          and(eq(costType.id, costTypeId), eq(costType.organizationId, orgId)),
        )
        .limit(1);
      if (!type) return c.json({ error: "unknown cost type" }, 400);

      let projectId: string;
      let taskId: string | null = null;
      if (body.taskId) {
        const t = await ownedTask(orgId, body.taskId);
        if (!t) return c.json({ error: "unknown task" }, 400);
        taskId = t.id;
        projectId = t.projectId;
      } else {
        const p = await ownedProject(orgId, body.projectId);
        if (!p) return c.json({ error: "unknown project" }, 400);
        projectId = p.id;
      }

      const owning = await ownedProject(orgId, projectId);
      if (!owning) return c.json({ error: "unknown project" }, 400);

      // Rounded once, from thousandths, so a half day of scaffold is exact.
      // Refused here, before the books are asked, when the row cannot hold it.
      const costCents = fits(
        Math.round((type.unitCostCents * unitsMilli) / 1000),
        "unitsMilli",
      );
      const chargeCents = fits(
        Math.round((type.unitChargeCents * unitsMilli) / 1000),
        "unitsMilli",
      );

      /*
       * Each cost is a new posting, so a type whose account was archived
       * since it was set up is refused rather than posted into an account
       * the chart has hidden.
       */
      if (type.accountId && !(await ownedAccount(orgId, type.accountId, {}))) {
        return c.json(
          {
            error: `${type.name} posts to an account that has been archived. Restore it in the chart of accounts first.`,
          },
          409,
        );
      }
      const expenseAccount =
        type.accountId ??
        (await ensureAccount(orgId, CORE_ACCOUNTS.generalExpense));
      // Paid through the bank: a project's costs are suppliers and materials,
      // not the till. It was Cash, which nothing ever paid them from.
      const cash = await bankAccountFor(orgId);

      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;

      /**
       * The books and the record, in one commit.
       *
       * The posting comes first so a refusal — an unbalanced entry, a closed
       * period — costs nothing, and the insert joins it so the reverse cannot
       * happen either. These used to be two commits in that order, which was
       * the safe direction but not a safe pair: a posting that succeeded and
       * an insert that then failed left an expense in the profit and loss
       * with nothing on this screen behind it, and no way to find it from
       * here.
       *
       * The catch stays outside the transaction body on purpose. Inside, a
       * return would swallow the throw, Drizzle would see the callback resolve
       * and commit the half-finished work — a rollback turned into a silent
       * success, which is worse than the bug being fixed.
       */
      const billable = asFlag(body.billable, "billable", true);
      let posted = false;
      let row: typeof costEntry.$inferSelect | undefined;
      try {
        row = await db.transaction(async (tx) => {
          const entry = await postJournalEntry(
            orgId,
            `${type.name} — ${owning.name}`,
            `project-cost:${projectId}`,
            [
              {
                accountId: expenseAccount,
                debitCents: costCents,
                // The line that makes the job's profitability a ledger question.
                classId: owning.classId ?? null,
              },
              { accountId: cash, creditCents: costCents },
            ],
            // Noon UTC on the day typed, which is a day: its UTC date.
            spentAt,
            { tx, day: true },
          );
          posted = true;

          const [made] = await tx
            .insert(costEntry)
            .values({
              organizationId: orgId,
              projectId,
              taskId,
              costTypeId: type.id,
              userId: session?.user?.id ?? null,
              spentOn,
              unitsMilli,
              costCents,
              chargeCents,
              comment: asTextOrNothing(body.comment, "comment"),
              billable,
              journalEntryId: entry.id,
            })
            .returning();
          if (!made) throw new Error("the cost was not written");
          return made;
        });
      } catch (err) {
        // Only the books refusing is a 409. Once the entry is posted, anything
        // that fails after it is a fault in this module, and answering 409
        // would tell the caller to fix a request that was never the problem.
        if (posted) throw err;
        return c.json(
          { error: (err as Error).message || "the books refused this" },
          409,
        );
      }

      /**
       * Whether that took the job past what it was meant to cost.
       *
       * Told, not asked. The audit's gap was that a budget could be blown
       * through with nothing saying so — but a business of nine people buying
       * materials it needs should not be stopped by a workflow, and this
       * module refuses a configurable approval matrix for the same reason it
       * refuses a configurable status matrix: genuinely useful at two hundred
       * people, an empty screen at nine.
       *
       * So the answer arrives with the cost that caused it, on the screen of
       * the person who recorded it, at the moment they recorded it. The entry
       * already carries who they were.
       */
      return c.json(
        { cost: row, budget: await jobMoney(orgId, owning.id) },
        201,
      );
    },
  );

  ctx.app.get(
    "/api/projects/:id/costs",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const rows = await db
        .select({
          cost: costEntry,
          typeName: costType.name,
          unit: costType.unit,
        })
        .from(costEntry)
        .leftJoin(
          costType,
          and(
            eq(costType.id, costEntry.costTypeId),
            eq(costType.organizationId, costEntry.organizationId),
          ),
        )
        .where(
          and(
            eq(costEntry.organizationId, orgId),
            eq(costEntry.projectId, found.id),
          ),
        )
        .orderBy(costEntry.spentOn);

      return c.json({
        costs: rows,
        totalCents: rows.reduce((n, r) => n + r.cost.costCents, 0),
      });
    },
  );

  // --- what it was supposed to cost -----------------------------------------

  ctx.app.post(
    "/api/projects/:id/budgets",
    requireSession(),
    requirePermission({ projects: ["budget"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const plan = await priceBudget(
        orgId,
        (await c.req.json()) as Record<string, unknown>,
      );
      if ("error" in plan) return c.json({ error: plan.error }, 400);

      const made = await writeBudget(db, orgId, found.id, plan);
      if (!made) return c.json({ error: "the budget was not created" }, 500);

      return c.json({ budget: made, lines: plan.priced.length }, 201);
    },
  );

  /**
   * Planned beside actual, which is the only question a budget is asked.
   *
   * Labour actual comes from the time entries, unit actual from the cost
   * entries — both already priced and frozen at the moment they were recorded,
   * so this route adds up and does not re-price anything.
   */
  /**
   * Taking a budget off a job.
   *
   * A job's planned figure is the sum of every budget saved against it, which
   * is right — a build is budgeted in phases and each is its own plan — and
   * meant that one typed wrong inflated the plan for ever, because there was
   * a route to create a budget, a route to list them, and nothing else.
   *
   * Deleting is safe in a way that deleting a *cost* would not be: a budget is
   * a plan and touches no journal entry. Only `POST /api/projects/costs` posts
   * to the books, and nothing here unposts anything.
   *
   * Correcting one is deleting it and saving the replacement, deliberately.
   * The lines are priced by the server from the rate card on the budget's own
   * date, so an "edit" that kept the row and repriced the lines would be a
   * different budget wearing the same id — and the ratio a report showed last
   * week would change with nothing recording that it had.
   */
  /**
   * Correcting a budget: the replacement is saved and the original removed, in
   * one act.
   *
   * This is deliberately **not** an edit. Keeping the row and repricing its
   * lines would be a different budget wearing the same id, and the ratio a
   * report showed last week would change with nothing recording that it had.
   * The replacement gets its own id and its own `pricedOn`, which is the honest
   * description of what happened.
   *
   * What it fixes is that correcting one used to be two requests from the
   * browser — delete, then create — so a business that expected one action did
   * two, and a failure between them left the job with no budget at all and the
   * planned figure quietly wrong. Both writes are in one transaction now:
   * either the correction lands or nothing moves.
   *
   * The original is read and checked for ownership before anything is written,
   * so a budget id from another business cannot delete a row here.
   */
  ctx.app.post(
    "/api/projects/budgets/:budgetId/replace",
    requireSession(),
    requirePermission({ projects: ["budget"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("budgetId") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);

      const [existing] = await db
        .select({ id: budget.id, projectId: budget.projectId })
        .from(budget)
        .where(and(eq(budget.organizationId, orgId), eq(budget.id, id)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      const plan = await priceBudget(
        orgId,
        (await c.req.json()) as Record<string, unknown>,
      );
      if ("error" in plan) return c.json({ error: plan.error }, 400);

      /*
       * The original locked, and asked again whether it is still there.
       * Read only before the transaction, a correction pressed twice found it
       * both times, both saved a replacement and both erased the one original
       * — two budgets where there had been one, and the job's plan doubled.
       * The second press now waits on the first and finds nothing to replace.
       */
      const made = await db.transaction(async (tx) => {
        const [still] = await tx
          .select({ id: budget.id })
          .from(budget)
          .where(and(eq(budget.organizationId, orgId), eq(budget.id, id)))
          .for("update");
        if (!still) return null;
        const row = await writeBudget(tx, orgId, existing.projectId, plan);
        if (!row) throw new Error("the budget was not created");
        await eraseBudget(tx, orgId, existing.id);
        return row;
      });
      if (!made) {
        return c.json(
          { error: "that budget has already been replaced or taken off" },
          409,
        );
      }

      return c.json({ budget: made, lines: plan.priced.length, replaced: id });
    },
  );

  ctx.app.delete(
    "/api/projects/budgets/:budgetId",
    requireSession(),
    requirePermission({ projects: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("budgetId") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);

      const [existing] = await db
        .select({ id: budget.id })
        .from(budget)
        .where(and(eq(budget.organizationId, orgId), eq(budget.id, id)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      // Lines and budget together, as a replacement does.
      await db.transaction((tx) => eraseBudget(tx, orgId, existing.id));
      return c.json({ deleted: true });
    },
  );

  ctx.app.get(
    "/api/projects/:id/budgets",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const budgets = await db
        .select()
        .from(budget)
        .where(
          and(eq(budget.organizationId, orgId), eq(budget.projectId, found.id)),
        )
        .orderBy(budget.createdAt);

      const [labour] = await db
        .select({
          cents: sumCents(timeEntry.costCents),
        })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            eq(timeEntry.projectId, found.id),
          ),
        );
      const [units] = await db
        .select({
          cents: sumCents(costEntry.costCents),
        })
        .from(costEntry)
        .where(
          and(
            eq(costEntry.organizationId, orgId),
            eq(costEntry.projectId, found.id),
          ),
        );

      const plannedLabour = budgets.reduce(
        (n, b) => n + b.plannedLabourCents,
        0,
      );
      const plannedUnits = budgets.reduce((n, b) => n + b.plannedUnitCents, 0);
      const planned = plannedLabour + plannedUnits;
      const actual = (labour?.cents ?? 0) + (units?.cents ?? 0);

      /**
       * The lines come with the budgets, because correcting one needs them.
       *
       * A correction is the same form filled in again, and a form that cannot
       * be pre-filled makes the person retype what is already stored — which is
       * how a correction introduces a second mistake. One query for the lot
       * rather than one per budget.
       */
      const rows = budgets.length
        ? await db
            .select()
            .from(budgetLine)
            .where(
              and(
                eq(budgetLine.organizationId, orgId),
                inArray(
                  budgetLine.budgetId,
                  budgets.map((b) => b.id),
                ),
              ),
            )
        : [];
      /*
       * Somebody else's labour line, without how long and how much.
       *
       * A labour line is a named person, minutes, and those minutes priced at
       * their cost rate, so one divided by the other is the person's wage —
       * which the rate card and the hours report refuse to `projects:read`
       * alone. The same rule as the hours report: update or budget reads
       * everybody's, anybody reads their own. The totals stay; they are the
       * job's, not one person's.
       */
      const self = (c.get("session") as { user?: { id?: string } } | undefined)
        ?.user?.id;
      const seesPay =
        !rows.some((r) => r.kind === "labour" && r.userId !== self) ||
        (await mayAccess(c.req.raw.headers, { projects: ["update"] })) ||
        (await mayAccess(c.req.raw.headers, { projects: ["budget"] }));
      const shown = seesPay
        ? rows
        : rows.map((r) => {
            if (r.kind !== "labour" || r.userId === self) return r;
            const { quantity: _minutes, amountCents: _cost, ...who } = r;
            return who;
          });
      const linesFor = new Map<string, typeof shown>();
      for (const row of shown) {
        const list = linesFor.get(row.budgetId) ?? [];
        list.push(row);
        linesFor.set(row.budgetId, list);
      }

      return c.json({
        budgets: budgets.map((b) => ({
          ...b,
          lines: linesFor.get(b.id) ?? [],
        })),
        planned: {
          labourCents: plannedLabour,
          unitCents: plannedUnits,
          totalCents: planned,
        },
        actual: {
          labourCents: labour?.cents ?? 0,
          unitCents: units?.cents ?? 0,
          totalCents: actual,
        },
        /**
         * How much of the budget has been used, as a whole percent.
         *
         * Null rather than zero when nothing was planned: a job with no budget
         * is not a job that is 0% through its budget, and a screen drawing an
         * empty progress bar for it would be saying something untrue.
         */
        ratioSpent: planned ? Math.round((actual / planned) * 100) : null,
      });
    },
  );

  /**
   * What every job is costing, in one list.
   *
   * The screen a business opens on a Monday. Four totals per project, from
   * three grouped queries merged here rather than one query per project: a
   * firm with forty jobs would otherwise make forty round trips to draw one
   * table.
   *
   * Correlated subqueries in the select list would have been fewer lines and
   * quietly returned nought for every row — which is what the first version of
   * this did, and what the test caught. Three plain group-bys are longer and
   * are obviously right.
   */
  ctx.app.get(
    "/api/projects/money",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      const rows = await db
        .select({
          id: project.id,
          name: project.name,
          key: project.key,
          status: project.status,
        })
        .from(project)
        .where(
          and(
            eq(project.organizationId, orgId),
            isNull(project.archivedAt),
            eq(project.isTemplate, false),
          ),
        )
        .orderBy(project.name);

      const labour = await db
        .select({
          projectId: timeEntry.projectId,
          costCents: sumCents(timeEntry.costCents),
          unbilledCents:
            sql`coalesce(sum(${timeEntry.chargeCents}) filter (where ${timeEntry.billable} and ${unbilledHour}), 0)::bigint`.mapWith(
              centsFromDriver,
            ),
        })
        .from(timeEntry)
        .where(eq(timeEntry.organizationId, orgId))
        .groupBy(timeEntry.projectId);

      const costs = await db
        .select({
          projectId: costEntry.projectId,
          costCents: sumCents(costEntry.costCents),
        })
        .from(costEntry)
        .where(eq(costEntry.organizationId, orgId))
        .groupBy(costEntry.projectId);

      const planned = await db
        .select({
          projectId: budget.projectId,
          plannedCents: sumCents(
            sql`${budget.plannedLabourCents}::bigint + ${budget.plannedUnitCents}`,
          ),
        })
        .from(budget)
        .where(eq(budget.organizationId, orgId))
        .groupBy(budget.projectId);

      const byProject = <T extends { projectId: string }>(list: T[]) =>
        new Map(list.map((r) => [r.projectId, r]));
      const labourBy = byProject(labour);
      const costsBy = byProject(costs);
      const plannedBy = byProject(planned);

      return c.json({
        projects: rows.map((r) => ({
          ...r,
          labourCents: labourBy.get(r.id)?.costCents ?? 0,
          unbilledCents: labourBy.get(r.id)?.unbilledCents ?? 0,
          costCents: costsBy.get(r.id)?.costCents ?? 0,
          plannedCents: plannedBy.get(r.id)?.plannedCents ?? 0,
        })),
      });
    },
  );
}
