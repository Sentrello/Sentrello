import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, gte, inArray, lte, schema, sql } from "@sentrello/db";
import { lineTotals, sumCents } from "@sentrello/db/money";
import {
  asFlag,
  asTextOrNothing,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { jobMoney } from "./budgets";
import { asDayOrNothing, asStoredWhole, refuseUnwritable } from "./helpers";
import { priceMinutes, unbilledHour } from "./money";
import { isUuid, ownedMember, ownedProject } from "./projects";
import { project, task, timeEntry } from "./schema";
import { priceUnpricedHours, rateFor } from "./settings";
import { ownedTask } from "./tasks";
import { namesFor } from "./views";

/**
 * Hours worked, and what becomes of them.
 *
 * Many tools track time so a report can be run. This one tracks it so an
 * invoice can be raised, which is why every entry carries a charge as well as a
 * cost, and why `invoiceLineId` is the most important column in the table: it
 * is the only thing standing between a business and charging the same hour
 * twice.
 */
/**
 * A day from the query string, as the column stores it, or a refusal.
 *
 * `spentOn` is a `date` column and these filters passed the raw query value
 * straight into the comparison — so `?from=last-tuesday` reached Postgres,
 * which threw `22007` and came back as a 500 and "something went wrong". Nine
 * of them across the two listing routes, on every combination the probe sent.
 *
 * `demandDay` throws `UnreadableDateError`, which the host answers as a 400
 * with the message in it — the same way every date in the platform is read.
 * Formatted back to `YYYY-MM-DD` because the column is a day and the
 * comparison is a string one.
 */
function dayParam(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return demandDay(value).toISOString().slice(0, 10);
}

/**
 * Whether this caller may touch hours that are somebody else's.
 *
 * `projects:log-time` is a timesheet, and a timesheet is your own: with it you
 * log, correct and remove your hours and nobody else's. Putting in the gang's
 * day, or fixing a colleague's, is the manager's job and needs
 * `projects:update` — the module's planning permission, the same one that
 * takes somebody else off a task. Until 9 October 2026 `log-time` alone let
 * anybody book, re-price and delete any colleague's hours, invoiced ones
 * excepted.
 *
 * Answers the refusal, or nothing when the caller may go on.
 */
async function refuseSomebodyElses(
  c: RouteContext,
  ownerId: string,
): Promise<Response | null> {
  const session = c.get("session") as { user?: { id?: string } } | undefined;
  if (ownerId === session?.user?.id) return null;
  if (await mayAccess(c.req.raw.headers, { projects: ["update"] })) return null;
  return c.json(
    {
      error:
        "hours that are somebody else's need projects: update; you can log and change your own",
    },
    403,
  );
}

/**
 * What an hour carries and nobody types.
 *
 * Its worth is priced from the person's rate on the day, and the two links are
 * written by invoicing and by the books. A figure sent for any of them was
 * answered 200 and the hour kept the one it had.
 */
const TIME_UNWRITABLE = {
  costCents:
    "is priced from the person's cost rate on the day — send minutes or spentOn",
  chargeCents:
    "is priced from the person's charge rate on the day — send minutes, spentOn or billable",
  invoiceLineId: "is set when the hour is invoiced",
  journalEntryId: "is set when the hour is posted to the books",
};

export function registerTime(ctx: ModuleContext) {
  /**
   * The report somebody else reads: everybody's hours, and what they are worth.
   *
   * `projects:read` rather than `log-time`, because this is the manager's half
   * of the timesheet — the personal half is `/mine` below, and which of the two
   * a screen asks for is the whole of who can see whose days.
   *
   * It answered raw rows until 2026-09-29 and nothing called it: a
   * time-and-cost report whose columns were four UUIDs is not a report, and
   * the Time screen showed one hard-coded week of your own hours instead. The
   * project, the task and the person are joined here for the same reason
   * `/mine` joins two of them — a screen that had to resolve them itself would
   * be a second, worse copy of this query. Names come through `namesFor`, so a
   * user id that is no longer a member of this business resolves to nothing
   * rather than to somebody.
   */
  ctx.app.get(
    "/api/projects/time",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const projectId = c.req.query("projectId");
      const userId = c.req.query("userId");
      /**
       * Everybody's hours carry everybody's cost, and a cost per hour is a
       * wage. `projects:read` is needed to pick a job to log against, so
       * holding it cannot also be what opens the team's pay: anybody's hours
       * but your own need `projects:update` or `projects:budget`. Refused
       * rather than narrowed to yours, so a report never answers a different
       * question from the one asked.
       */
      const self = (c.get("session") as { user?: { id?: string } } | undefined)
        ?.user?.id;
      if (
        (!userId || userId !== self) &&
        !(await mayAccess(c.req.raw.headers, { projects: ["update"] })) &&
        !(await mayAccess(c.req.raw.headers, { projects: ["budget"] }))
      ) {
        return c.json(
          {
            error:
              "everybody's hours need projects: update or projects: budget; ask for your own with userId",
          },
          403,
        );
      }
      const from = dayParam(c.req.query("from"));
      const to = dayParam(c.req.query("to"));

      const rows = await db
        .select({
          entry: timeEntry,
          projectName: project.name,
          projectKey: project.key,
          taskSubject: task.subject,
          unbilled: sql<boolean>`(${timeEntry.billable} and ${unbilledHour})`,
        })
        .from(timeEntry)
        .leftJoin(
          project,
          and(
            eq(project.id, timeEntry.projectId),
            eq(project.organizationId, timeEntry.organizationId),
          ),
        )
        .leftJoin(
          task,
          and(
            eq(task.id, timeEntry.taskId),
            eq(task.organizationId, timeEntry.organizationId),
          ),
        )
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            ...(projectId && isUuid(projectId)
              ? [eq(timeEntry.projectId, projectId)]
              : []),
            ...(userId ? [eq(timeEntry.userId, userId)] : []),
            ...(from ? [gte(timeEntry.spentOn, from)] : []),
            ...(to ? [lte(timeEntry.spentOn, to)] : []),
            ...(c.req.query("unbilled") === "yes"
              ? [eq(timeEntry.billable, true), unbilledHour]
              : []),
          ),
        )
        .orderBy(timeEntry.spentOn, timeEntry.createdAt);

      const names = await namesFor(
        orgId,
        rows.map((r) => r.entry.userId),
      );

      const totals = rows.reduce(
        (acc, { entry, unbilled }) => ({
          minutes: acc.minutes + entry.minutes,
          costCents: acc.costCents + (entry.costCents ?? 0),
          chargeCents: acc.chargeCents + (entry.chargeCents ?? 0),
          unbilledCents:
            acc.unbilledCents + (unbilled ? (entry.chargeCents ?? 0) : 0),
        }),
        { minutes: 0, costCents: 0, chargeCents: 0, unbilledCents: 0 },
      );

      return c.json({
        entries: rows.map((r) => ({
          ...r,
          personName: names.get(r.entry.userId) ?? null,
        })),
        totals,
      });
    },
  );

  /**
   * Logging an hour.
   *
   * `projects:log-time` rather than `projects:update`, because everybody on the
   * job fills in a timesheet and far fewer people move dates. A business that
   * could not separate those two would have to choose between a timesheet
   * nobody fills in and a plan anybody can rewrite. Your own hours, that is:
   * a `userId` naming anybody else is refused without `projects:update`.
   */
  ctx.app.post(
    "/api/projects/time",
    requireSession(),
    requirePermission({ projects: ["log-time"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, TIME_UNWRITABLE);

      const minutes = asStoredWhole(body.minutes, "minutes");
      if (!Number.isInteger(minutes) || minutes <= 0) {
        return c.json(
          { error: "how many minutes? a whole number above zero" },
          400,
        );
      }
      /**
       * A day's work has an upper bound.
       *
       * Twenty-four hours in one entry is a typo — 480 typed as 4800 — and it
       * would go on an invoice. Refusing it costs a business nothing, because
       * a genuine long day is still two entries.
       */
      if (minutes > 24 * 60) {
        return c.json(
          { error: "that is more than a day — split it into separate entries" },
          400,
        );
      }

      // A day or a refusal naming it: the shape check alone let the 30th of
      // February through to Postgres, which answered with a 500.
      const spentOn = asDayOrNothing(body.spentOn, "spentOn");
      if (!spentOn) {
        return c.json({ error: "which day was this worked?" }, 400);
      }

      let projectId: string | null = null;
      let taskId: string | null = null;
      let billable = asFlag(body.billable, "billable", true);

      if (body.taskId) {
        const t = await ownedTask(orgId, body.taskId);
        if (!t) return c.json({ error: "unknown task" }, 400);
        taskId = t.id;
        projectId = t.projectId;
        // A task marked non-billable makes its hours non-billable, whatever
        // the entry says: the decision belongs to the work, not the timesheet.
        if (!t.billable) billable = false;
      } else {
        const p = await ownedProject(orgId, body.projectId);
        if (!p) return c.json({ error: "unknown project" }, 400);
        projectId = p.id;
      }

      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const asked = asText(body.userId, "userId", session?.user?.id ?? "");
      if (!asked) return c.json({ error: "who worked these hours?" }, 400);
      const refused = await refuseSomebodyElses(c, asked);
      if (refused) return refused;
      /**
       * Hours belong to somebody who works here.
       *
       * The route accepts a `userId` so a foreman can put in the gang's day,
       * and until now it took whatever it was given — so an hour could be
       * booked, priced and invoiced against somebody at another business, and
       * their name would come back on the planner as if they were staff.
       */
      const userId = await ownedMember(orgId, asked);
      if (!userId) return c.json({ error: "nobody here has that id" }, 400);

      /**
       * Priced at the rate in force on the day the work happened, and frozen.
       *
       * Looked up now rather than when the entry is read, because a rate rise
       * next April must not silently rewrite what last month's job cost. That
       * is the difference between a costing a business can defend to its
       * accountant and one that changes under it.
       */
      const rate = await rateFor(orgId, userId, spentOn);
      const costCents = priceMinutes(rate.costCents, minutes);
      const chargeCents = billable
        ? priceMinutes(rate.chargeCents, minutes)
        : 0;

      const [row] = await db
        .insert(timeEntry)
        .values({
          organizationId: orgId,
          projectId: projectId as string,
          taskId,
          userId,
          spentOn,
          minutes,
          comment: asTextOrNothing(body.comment, "comment"),
          billable,
          costCents,
          chargeCents,
        })
        .returning();

      /**
       * Hours spend a budget as surely as materials do.
       *
       * The same figure the cost route answers with, from the same function,
       * so a day logged and a delivery booked report the job's position the
       * same way. Absent where the hours are on no job at all.
       */
      return c.json(
        {
          entry: row,
          // No rate in force on that day: the screen says so, because a
          // nought here is otherwise indistinguishable from free work.
          unpriced: !rate.costCents && !rate.chargeCents,
          ...(projectId ? { budget: await jobMoney(orgId, projectId) } : {}),
        },
        201,
      );
    },
  );

  ctx.app.patch(
    "/api/projects/time/:entryId",
    requireSession(),
    requirePermission({ projects: ["log-time"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [existing] = await db
        .select()
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.id, c.req.param("entryId") ?? ""),
            eq(timeEntry.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);
      const refused = await refuseSomebodyElses(c, existing.userId);
      if (refused) return refused;

      /**
       * An invoiced hour is not editable.
       *
       * The customer has the bill. Changing the hours behind it leaves the
       * invoice saying one thing and the timesheet another, and the business
       * finds out when somebody queries the bill and the evidence has moved.
       */
      if (await onLiveInvoice(orgId, existing.id)) {
        return c.json(
          { error: "this hour is on an invoice — credit the invoice instead" },
          409,
        );
      }

      const body = (await c.req.json()) as Record<string, unknown>;
      /*
       * Who, and on which job, are fixed once logged. Moving an hour between
       * jobs moves it between budgets and between customers' bills, and that
       * is a delete and a new entry, each of which says what it did.
       */
      refuseUnwritable(body, {
        ...TIME_UNWRITABLE,
        projectId:
          "stays the job the hour was logged against — delete it and log it again",
        taskId:
          "stays the task the hour was logged against — delete it and log it again",
        userId:
          "stays the person who worked the hour — delete it and log it again",
      });
      const patch: Record<string, unknown> = { updatedAt: new Date() };

      if (body.minutes !== undefined) {
        const minutes = asStoredWhole(body.minutes, "minutes");
        if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 24 * 60) {
          return c.json({ error: "minutes must be a whole day or less" }, 400);
        }
        patch.minutes = minutes;
      }
      if (body.comment !== undefined) {
        patch.comment = asTextOrNothing(body.comment, "comment");
      }
      if (body.billable !== undefined) {
        patch.billable = asFlag(body.billable, "billable", false);
        // As when it was logged: an hour on a task nobody is billed for is
        // not billable either, whatever the box says.
        if (patch.billable && existing.taskId) {
          const t = await ownedTask(orgId, existing.taskId);
          if (t && !t.billable) patch.billable = false;
        }
      }
      if (body.spentOn !== undefined) {
        const spentOn = asDayOrNothing(body.spentOn, "spentOn");
        if (!spentOn) {
          return c.json({ error: "which day was this worked?" }, 400);
        }
        patch.spentOn = spentOn;
      }

      // Re-priced whenever the day, the length or the billable flag moves,
      // because all three change what it is worth.
      const minutes = (patch.minutes as number) ?? existing.minutes;
      const spentOn = (patch.spentOn as string) ?? existing.spentOn;
      const billable = (patch.billable as boolean) ?? existing.billable;
      const rate = await rateFor(orgId, existing.userId, spentOn);
      patch.costCents = priceMinutes(rate.costCents, minutes);
      patch.chargeCents = billable
        ? priceMinutes(rate.chargeCents, minutes)
        : 0;

      /*
       * And asked again by the write itself. The check above is a read, and
       * an invoice raised from the job between it and here took the hour at
       * its old length — the bill said one thing and the timesheet another.
       */
      const [row] = await db
        .update(timeEntry)
        .set(patch)
        .where(
          and(
            eq(timeEntry.id, existing.id),
            eq(timeEntry.organizationId, orgId),
            unbilledHour,
          ),
        )
        .returning();
      if (!row) {
        return c.json(
          { error: "this hour is on an invoice — credit the invoice instead" },
          409,
        );
      }
      return c.json({ entry: row });
    },
  );

  ctx.app.delete(
    "/api/projects/time/:entryId",
    requireSession(),
    requirePermission({ projects: ["log-time"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [existing] = await db
        .select({
          id: timeEntry.id,
          userId: timeEntry.userId,
        })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.id, c.req.param("entryId") ?? ""),
            eq(timeEntry.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);
      const refused = await refuseSomebodyElses(c, existing.userId);
      if (refused) return refused;
      if (await onLiveInvoice(orgId, existing.id)) {
        return c.json(
          { error: "this hour is on an invoice — credit the invoice instead" },
          409,
        );
      }
      // The same question asked by the delete, for the same reason: an hour
      // invoiced since the check would leave the bill billing nothing.
      const gone = await db
        .delete(timeEntry)
        .where(
          and(
            eq(timeEntry.id, existing.id),
            eq(timeEntry.organizationId, orgId),
            unbilledHour,
          ),
        )
        .returning({ id: timeEntry.id });
      if (gone.length === 0) {
        return c.json(
          { error: "this hour is on an invoice — credit the invoice instead" },
          409,
        );
      }
      return c.json({ deleted: true });
    },
  );

  /**
   * What could go on an invoice for this job today.
   *
   * Grouped by task, because that is how a customer reads a bill — "kitchen
   * units, 14 hours" and not fourteen lines of one hour each. The figure a
   * business asks for most often, and the one nothing else in the platform can
   * answer.
   */
  ctx.app.get(
    "/api/projects/:id/billable",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const rows = await db
        .select({
          taskId: timeEntry.taskId,
          subject: task.subject,
          minutes: sumCents(timeEntry.minutes),
          chargeCents: sumCents(timeEntry.chargeCents),
        })
        .from(timeEntry)
        .leftJoin(
          task,
          and(
            eq(task.id, timeEntry.taskId),
            eq(task.organizationId, timeEntry.organizationId),
          ),
        )
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            eq(timeEntry.projectId, found.id),
            eq(timeEntry.billable, true),
            unbilledHour,
          ),
        )
        .groupBy(timeEntry.taskId, task.subject);

      return c.json({
        lines: rows,
        totalCents: rows.reduce((n, r) => n + (r.chargeCents ?? 0), 0),
      });
    },
  );

  /**
   * Turning a job's billable hours into an invoice.
   *
   * It was promised from the start that "hours become invoice lines without
   * being retyped", and the invoicing module's own comment lists "the project
   * and deal modules" among the callers that send it lines. Neither was true.
   * Nothing anywhere called `POST /api/projects/time/invoiced`, so the
   * Ready-to-invoice panel listed hours it could never clear, and the
   * reachability sweep passed it because a line in the allow-list said "the
   * module that raises the invoice" — a plausible story about a module that did
   * not do it.
   *
   * This is the connection the platform is sold on, so it is worth saying how
   * it works. Invoicing is a different module and owns invoices; this raises
   * one by calling its published route in-process, forwarding the caller's own
   * cookie, so numbering, tax, totals and permissions are decided once by the
   * module that owns them. Importing its internals would have coupled this
   * package to another module's guts and given us a second implementation of
   * what an invoice is.
   *
   * **The invoice is created before the hours are marked, and that order is the
   * dangerous one**, so the failure is compensated rather than hoped away: if
   * marking fails the invoice is voided immediately, because an invoice that
   * exists while its hours still look billable is how the same hour reaches two
   * bills. If the void also fails the error names the invoice, because at that
   * point a person has to look.
   */
  ctx.app.post(
    "/api/projects/:id/invoice",
    requireSession(),
    requirePermission({ invoicing: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      if (!found.contactId) {
        return c.json(
          {
            error:
              "this job has nobody to bill — set who it is for before invoicing it",
          },
          400,
        );
      }

      /*
       * One invoice run per job at a time. The invoice is raised before its
       * hours are marked, so ten presses at once each raised one, nine lost
       * the marking, voided theirs and answered 500 with a number burned.
       * Held for the whole run, a second press is told so without waiting:
       * waiting would hold a connection the first run's own calls need.
       */
      return db.transaction(async (tx) => {
        const [lock] = (await tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtext(${`project-invoice:${found.id}`})) as held`,
        )) as unknown as { held: boolean }[];
        if (!lock?.held) {
          return c.json({ error: "this job is already being invoiced" }, 409);
        }

        /*
         * Hours logged before their rate existed are priced from the rate in
         * force on their day, and any still without one stop the run. Billed
         * inside a line at nothing, they dragged the line's rate down with
         * them and the customer read a quarter of the real price per hour.
         */
        await priceUnpricedHours(orgId, found.id);
        const [unpriced] = await db
          .select({ minutes: sumCents(timeEntry.minutes) })
          .from(timeEntry)
          .where(
            and(
              eq(timeEntry.organizationId, orgId),
              eq(timeEntry.projectId, found.id),
              eq(timeEntry.billable, true),
              sql`coalesce(${timeEntry.chargeCents}, 0) = 0`,
              unbilledHour,
            ),
          );
        if (unpriced?.minutes) {
          return c.json(
            {
              error: `${(unpriced.minutes / 60).toFixed(1)} billable hours on this job have no hourly rate on the day they were worked — set a rate covering those days, or mark the hours not billable, before invoicing`,
            },
            400,
          );
        }

        /**
         * Grouped by task, the same shape the Ready-to-invoice panel shows, and
         * the same shape a customer reads: "kitchen units, 14 hours" rather than
         * fourteen lines of one hour.
         */
        const groups = await db
          .select({
            taskId: timeEntry.taskId,
            subject: task.subject,
            minutes: sumCents(timeEntry.minutes),
            chargeCents: sumCents(timeEntry.chargeCents),
            ids: sql<string[]>`array_agg(${timeEntry.id}::text)`,
            // Whether every hour in the group was charged at the same rate.
            oneRate: sql<boolean>`min(${timeEntry.chargeCents}::numeric * 60 / ${timeEntry.minutes}) = max(${timeEntry.chargeCents}::numeric * 60 / ${timeEntry.minutes})`,
          })
          .from(timeEntry)
          .leftJoin(
            task,
            and(
              eq(task.id, timeEntry.taskId),
              eq(task.organizationId, timeEntry.organizationId),
            ),
          )
          .where(
            and(
              eq(timeEntry.organizationId, orgId),
              eq(timeEntry.projectId, found.id),
              eq(timeEntry.billable, true),
              unbilledHour,
            ),
          )
          .groupBy(timeEntry.taskId, task.subject)
          // A fixed order, so the invoice reads the same however often it is
          // raised, and the hours are marked in the order the lines are written.
          .orderBy(task.subject, timeEntry.taskId);

        if (!groups.length) {
          return c.json({ error: "no billable hours are outstanding" }, 400);
        }

        const lines = groups.map((g) => {
          const hoursMilli = Math.round((g.minutes * 1000) / 60);
          const perHour = g.minutes
            ? Math.round((g.chargeCents * 60) / g.minutes)
            : 0;
          /**
           * Hours times a rate, but only when that is exactly what was charged.
           *
           * Entries in one task can carry different rates — two people, or one
           * person either side of a rate change — and hours times an average is
           * then a total that disagrees with the ledger by a few pence. Where it
           * does not divide out exactly the line bills the amount that was
           * actually recorded and names the hours in words, which is honest and
           * cannot drift. A blend that happens to divide out is still a blend:
           * one hour at 50 and one at 70 is not two hours at 60, so a line only
           * names a rate when every hour in it was charged that rate.
           *
           * Asked of `lineTotals`, the arithmetic the invoice itself will run,
           * rather than of a copy of it: 1.15 hours at 52.50 is 6,037.5 by
           * integers and a hair under it in floating point, so a line that
           * looked exact here was billed a cent short there.
           */
          const exact =
            g.oneRate &&
            lineTotals([{ quantity: hoursMilli / 1000, unitPrice: perHour }])
              .subtotal === g.chargeCents;
          const hours = (g.minutes / 60).toFixed(1);
          const what = g.subject ?? found.name;
          return exact
            ? {
                description: what,
                quantityMilli: hoursMilli,
                unit: "hour",
                unitPrice: perHour,
              }
            : {
                description: `${what} — ${hours} hours`,
                quantityMilli: 1000,
                unit: "job",
                unitPrice: g.chargeCents,
              };
        });

        const made = await ctx.app.request("http://localhost/api/invoices", {
          method: "POST",
          headers: c.req.raw.headers,
          /*
           * No due date and no currency. The invoicing module has a default for
           * both and a draft can be edited before it is issued — accepting them
           * here would have been two parameters no screen sends, which is how a
           * route grows options nobody can reach.
           */
          body: JSON.stringify({
            contactId: found.contactId,
            status: "draft",
            lines,
          }),
        });
        if (made.status !== 201) {
          const why = (await made.json().catch(() => ({}))) as {
            error?: string;
          };
          return c.json(
            { error: why.error ?? "the invoice could not be raised" },
            400,
          );
        }
        const { invoice } = (await made.json()) as {
          invoice: { id: string; number: string | null };
        };

        /**
         * The lines back, in the order they were sent.
         *
         * Sort order rather than description: two tasks can be called the same
         * thing, and matching on text would put one task's hours against the
         * other's line.
         */
        const written = await db
          .select({ id: schema.invoiceLines.id })
          .from(schema.invoiceLines)
          .where(eq(schema.invoiceLines.invoiceId, invoice.id))
          .orderBy(schema.invoiceLines.sortOrder);

        try {
          if (written.length !== groups.length) {
            throw new Error(
              `the invoice came back with ${written.length} lines for ${groups.length} groups of hours`,
            );
          }
          /*
           * Marked through this module's own published route rather than by
           * writing the column here.
           *
           * It used to be written here, which left `POST
           * /api/projects/time/invoiced` with no caller at all while the
           * allow-list said this route was the one calling it — the same excuse
           * that was a lie once already, true for a different reason the second
           * time. Worse than the dead route: the two disagreed. That route
           * refuses a batch where any hour is already on an invoice, with a 409
           * naming how many; this quietly skipped them, so an hour that had
           * somehow been claimed twice produced an invoice line billing nobody
           * and no complaint anywhere.
           *
           * One implementation, and the stricter one. A refusal throws into the
           * compensation below, which voids the invoice — which is the right
           * answer to "some of these hours are already billed".
           */
          for (const [at, group] of groups.entries()) {
            const lineId = written[at]?.id;
            if (!lineId) throw new Error("a line came back without an id");
            const marked = await ctx.app.request(
              "http://localhost/api/projects/time/invoiced",
              {
                method: "POST",
                headers: c.req.raw.headers,
                body: JSON.stringify({
                  invoiceLineId: lineId,
                  entryIds: group.ids,
                }),
              },
            );
            if (!marked.ok) {
              const why = (await marked.json().catch(() => ({}))) as {
                error?: string;
              };
              throw new Error(why.error ?? "the hours could not be marked");
            }
          }
        } catch (err) {
          /*
           * The hours this invoice did claim are let go first. Two invoices
           * raised at once can each win some groups and lose others; voiding
           * both without this left the won hours on a voided invoice, billable
           * by nobody.
           */
          if (written.length) {
            await db
              .update(timeEntry)
              .set({ invoiceLineId: null, updatedAt: new Date() })
              .where(
                and(
                  eq(timeEntry.organizationId, orgId),
                  inArray(
                    timeEntry.invoiceLineId,
                    written.map((w) => w.id),
                  ),
                ),
              );
          }
          // The compensation. A draft invoice posts nothing to the books, so
          // voiding it leaves the ledger untouched and the hours billable again.
          const undone = await ctx.app.request(
            `http://localhost/api/invoices/${invoice.id}/void`,
            { method: "POST", headers: c.req.raw.headers },
          );
          return c.json(
            {
              error: undone.ok
                ? "the hours could not be marked as invoiced, so the invoice was voided — nothing was billed"
                : `the hours could not be marked as invoiced and invoice ${invoice.number ?? invoice.id} could not be voided; it needs looking at`,
              detail: (err as Error).message,
            },
            500,
          );
        }

        return c.json({ invoice, lines: written.length }, 201);
      });
    },
  );

  /**
   * Marking hours as invoiced.
   *
   * Called by whatever raised the invoice, with the line those hours became.
   * Deliberately a separate step from creating the invoice: the entries are
   * this module's and the invoice is another's, and a write that spans both
   * would put one module's table inside the other's transaction.
   *
   * Refuses to touch an entry that already carries a line. Doing so is how the
   * same hour ends up on two bills, which is the mistake a customer would mind
   * most and notice last.
   */
  ctx.app.post(
    "/api/projects/time/invoiced",
    requireSession(),
    requirePermission({ invoicing: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      const invoiceLineId = asText(body.invoiceLineId, "invoiceLineId");
      if (!isUuid(invoiceLineId)) {
        return c.json({ error: "which invoice line?" }, 400);
      }
      // The line has to sit on one of this organization's own invoices — an
      // unverified id would mark hours as billed against a stranger's invoice.
      const [line] = await db
        .select({ id: schema.invoiceLines.id })
        .from(schema.invoiceLines)
        .innerJoin(
          schema.invoices,
          eq(schema.invoices.id, schema.invoiceLines.invoiceId),
        )
        .where(
          and(
            eq(schema.invoiceLines.id, invoiceLineId),
            eq(schema.invoices.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!line) return c.json({ error: "which invoice line?" }, 404);
      /*
       * Every id, or a refusal naming the field. Anything that was not one was
       * dropped on the way in, so a list with one bad entry billed the rest
       * and answered as though it had billed them all.
       */
      const ids: string[] = Array.isArray(body.entryIds) ? body.entryIds : [];
      if (!ids.length) return c.json({ error: "no hours named" }, 400);
      if (!ids.every(isUuid)) {
        throw new RequestFieldError(
          "entryIds",
          "entryIds has to be a list of time entry ids",
        );
      }

      const claimed = await db
        .select({ id: timeEntry.id })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            inArray(timeEntry.id, ids),
            sql`not ${unbilledHour}`,
          ),
        );
      if (claimed.length) {
        return c.json(
          {
            error: `${claimed.length} of those hours ${claimed.length > 1 ? "are" : "is"} already on an invoice`,
          },
          409,
        );
      }

      /*
       * All of them or none, decided by the update itself.
       *
       * The check above is a read. Two invoices raised from one job at once
       * both passed it; the second's update then claimed nothing and still
       * answered 200, so the route that raised it kept its invoice — the same
       * hours on two bills. A short count rolls the claim back and refuses,
       * which is the refusal the raising route voids its invoice on.
       */
      const want = new Set(ids).size;
      const rows = await db
        .transaction(async (tx) => {
          const claimed = await tx
            .update(timeEntry)
            .set({ invoiceLineId, updatedAt: new Date() })
            .where(
              and(
                eq(timeEntry.organizationId, orgId),
                inArray(timeEntry.id, ids),
                unbilledHour,
              ),
            )
            .returning({ id: timeEntry.id });
          if (claimed.length !== want) throw new HoursTaken();
          return claimed;
        })
        .catch((err) => {
          if (err instanceof HoursTaken) return null;
          throw err;
        });
      if (!rows) {
        return c.json(
          { error: "some of those hours were put on an invoice just now" },
          409,
        );
      }

      return c.json({ invoiced: rows.length });
    },
  );

  /**
   * The week a person fills in, rather than the report somebody else reads.
   *
   * Their own hours by default: a timesheet is a personal screen, and making
   * everybody's the default is how a business discovers its staff can see each
   * other's days.
   */
  ctx.app.get(
    "/api/projects/time/mine",
    requireSession(),
    requirePermission({ projects: ["log-time"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const userId = session?.user?.id ?? "";
      const from = dayParam(c.req.query("from"));
      const to = dayParam(c.req.query("to"));

      const rows = await db
        .select({
          entry: timeEntry,
          projectName: project.name,
          projectKey: project.key,
          taskSubject: task.subject,
        })
        .from(timeEntry)
        .leftJoin(
          project,
          and(
            eq(project.id, timeEntry.projectId),
            eq(project.organizationId, timeEntry.organizationId),
          ),
        )
        .leftJoin(
          task,
          and(
            eq(task.id, timeEntry.taskId),
            eq(task.organizationId, timeEntry.organizationId),
          ),
        )
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            eq(timeEntry.userId, userId),
            ...(from ? [gte(timeEntry.spentOn, from)] : []),
            ...(to ? [lte(timeEntry.spentOn, to)] : []),
          ),
        )
        .orderBy(timeEntry.spentOn);

      return c.json({
        entries: rows,
        totalMinutes: rows.reduce((n, r) => n + r.entry.minutes, 0),
      });
    },
  );
}

/** Whether a live invoice is billing this hour; a voided one is not. */
async function onLiveInvoice(orgId: string, id: string): Promise<boolean> {
  const [held] = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.id, id),
        eq(timeEntry.organizationId, orgId),
        sql`not ${unbilledHour}`,
      ),
    )
    .limit(1);
  return Boolean(held);
}

/** Thrown to take back a claim on hours some of which were already billed. */
class HoursTaken extends Error {}
