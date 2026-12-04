import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNotNull, or, sql } from "@sentrello/db";
import { retentionBacklog } from "@sentrello/db/retention";
import type {
  ModuleContext,
  RetentionPolicy,
  RouteContext,
} from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { CONTEXT_PAYLOADS, runSteps, runs, settings } from "./workflow-schema";

/**
 * How long an automation's log is kept, and what is left of it afterwards.
 *
 * Every firing writes a run and a row per step, each carrying a copy of what
 * the automation was working on. A business with a busy rule writes those
 * continuously and nothing had ever removed one. That is not an incident this
 * year; it is an incident in two years, on a customer's own server, and the
 * answer we would have had — log in and delete some rows — is not an answer to
 * give somebody who has no IT department.
 *
 * **The policy is here; the mechanism is the platform's.** Batching, the
 * wall-clock budget, the loop over every organisation, the isolation, the
 * backlog count and the nightly job all used to be written out in this file.
 * They are `ctx.registerRetention` now. Three tables in this product have the
 * same problem and two of them are Core's, so the sweep that fixes it belongs
 * where all three can reach it — and a copy of a sweep is a copy that drifts.
 *
 * **Two horizons, because there are two questions.** "It did not fire, why?"
 * is asked within days, and wants the payload: the record as it was, what each
 * step was given, what came back. "What did your software do in March?" is
 * asked by an accountant or an insurer a year later, and wants none of that —
 * only that a run happened, which automation and version, when, how long, and
 * how it ended. The first is heavy and goes stale; the second is about two
 * hundred bytes and stays true.
 *
 * So the detail is emptied at ninety days and the run stands as a summary
 * until two years. Both are the business's numbers, on its own settings, not
 * ours; zero on either means keep it for ever, which an instance under a legal
 * hold is entitled to choose.
 *
 * **Emptied, not deleted — the same words as the erasure.** The sweep nulls
 * exactly the keys `registerRunLogPrivacy` nulls, through the same list, and
 * now through the same function: the platform's engine empties a payload by
 * calling the erasure's own `emptied`. The two cannot disagree about what a
 * payload is, because there is only one of them.
 *
 * **Nothing financial is here and nothing financial ever will be.** Invoices,
 * payments and ledger entries are statutory records, and a policy pointed at
 * one no longer compiles — `NotStatutory` resolves the table to `never`, and
 * registration refuses it again at runtime.
 */

/** What an instance keeps if nobody ever opens the screen. */
export const RETENTION_DEFAULTS = { detailDays: 90, summaryDays: 730 };

const MANAGE = { crm: ["manage"] };
const READ = { crm: ["read"] };

export interface Retention {
  detailDays: number;
  summaryDays: number;
}

/** What this business keeps, or what it keeps by not having said. */
export async function retentionFor(organizationId: string): Promise<Retention> {
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, organizationId))
    .limit(1);
  return row
    ? { detailDays: row.detailDays, summaryDays: row.summaryDays }
    : { ...RETENTION_DEFAULTS };
}

/**
 * The run log, as the platform's sweep understands it.
 *
 * `finishedAt`, never `startedAt`: a run that waited six months for an
 * approval is old when it ended, not when it began. Null means it has not
 * ended — waiting, or running — and that context is live state the engine
 * resumes from, which the engine never touches whatever its age. Deleting live
 * state to save disk is a worse failure than the disk.
 *
 * A run left `running` by a crash therefore stays for ever. That is a handful
 * of rows per crash and it is deliberate: the alternative is a rule about how
 * long a run may plausibly take, which would eventually be wrong about a real
 * one and delete it mid-flight.
 */
export const RUN_LOG_POLICY: RetentionPolicy<typeof runs> = {
  id: "pro-workflow-runs",
  label: "Automation run log",
  table: runs,
  clock: runs.finishedAt,
  payloads: [{ column: runs.context, keys: [...CONTEXT_PAYLOADS] }],
  window: async (organizationId) => {
    const { detailDays, summaryDays } = await retentionFor(organizationId);
    return { emptyAfterDays: detailDays, removeAfterDays: summaryDays };
  },
  /**
   * The other half of the log, which lives in its own table.
   *
   * Called with the batch before the run itself is touched, which is the order
   * that matters in both phases. Removing the steps first leaves, if the power
   * goes in between, a run with no steps — which the same query offers again
   * and finishes; the other way round leaves orphan steps with no run to find
   * them by, growing in the dark. Emptying them first is the same argument: a
   * run whose context still holds a payload is offered again, and a run whose
   * context is empty is never looked at, so steps emptied after the run would
   * be steps stranded with their payloads for ever.
   */
  cascade: async (ids, organizationId, phase) => {
    const batch = and(
      eq(runSteps.organizationId, organizationId),
      inArray(runSteps.runId, ids),
    );
    const touched =
      phase === "remove"
        ? await db.delete(runSteps).where(batch).returning({ id: runSteps.id })
        : await db
            .update(runSteps)
            .set({ input: null, output: null })
            .where(
              and(
                batch,
                or(isNotNull(runSteps.input), isNotNull(runSteps.output)),
              ),
            )
            .returning({ id: runSteps.id });
    return touched.length;
  },
};

/**
 * Runs still outside what this business asked to keep.
 *
 * `moduleId` supplied here because the platform's backlog count asks for a
 * registered policy while only reading the policy half of it; the loader adds
 * the same field when the module registers.
 */
const owed = (organizationId: string) =>
  retentionBacklog({ ...RUN_LOG_POLICY, moduleId: "pro-core" }, organizationId);

/** A whole number of days, within a century, or a reason why not. */
function days(value: unknown): number | string {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return "must be a whole number of days";
  }
  if (value < 0 || value > 36_500) return "must be between 0 and 36500 days";
  return value;
}

export function registerWorkflowRetention(
  ctx: ModuleContext,
  proOnly: ProOnly,
) {
  ctx.registerRetention?.(RUN_LOG_POLICY);

  /**
   * What is kept, and for how long.
   *
   * On the automations screen rather than in a settings menu somewhere else:
   * the person who wonders why a run from last winter has no detail is looking
   * at the run, and the answer belongs where the question is asked.
   */
  /*
   * Four segments with a static third, deliberately. `/api/workflows/:id` is
   * registered above this and would swallow `/api/workflows/retention` whole,
   * handing "retention" to a lookup expecting a uuid — which it does, with a
   * 500 from Postgres rather than anything a caller could read.
   */
  ctx.app.get(
    "/api/workflows/settings/retention",
    requireSession(),
    requirePermission(READ),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const retention = await retentionFor(orgId);
      return c.json({
        ...retention,
        defaults: RETENTION_DEFAULTS,
        /*
         * The backlog on the read as well as on the dashboard. A business that
         * has just shortened its window wants to see the number go down, and a
         * business whose sweep has stopped sees a number that does not.
         */
        backlog: await owed(orgId),
      });
    },
  );

  ctx.app.put(
    "/api/workflows/settings/retention",
    requireSession(),
    requirePermission(MANAGE),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Partial<Retention>;
      const current = await retentionFor(orgId);

      const next = { ...current };
      for (const field of ["detailDays", "summaryDays"] as const) {
        if (body[field] === undefined) continue;
        const checked = days(body[field]);
        if (typeof checked === "string") {
          return c.json({ error: checked, field }, 400);
        }
        next[field] = checked;
      }

      /*
       * A summary cannot go before the detail it summarises. Refused rather
       * than quietly reconciled: somebody who types it has misread which box
       * is which, and silently swapping them is how a business discovers next
       * year that it kept ninety days of everything.
       */
      if (
        next.summaryDays > 0 &&
        (next.detailDays === 0 || next.summaryDays < next.detailDays)
      ) {
        return c.json(
          {
            error: `Keep runs for (${next.summaryDays} days) must be at least as long as Keep the detail for (${next.detailDays === 0 ? "forever" : `${next.detailDays} days`})`,
            field: "summaryDays",
          },
          400,
        );
      }

      await db
        .insert(settings)
        .values({ organizationId: orgId, ...next })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: { ...next, updatedAt: new Date() },
        });
      return c.json({ ...next, defaults: RETENTION_DEFAULTS });
    },
  );

  /**
   * On the dashboard, because a sweep that has stopped is invisible everywhere
   * else. A count, never a name: what a run was about is exactly the thing
   * that should not be on a screen anybody can see.
   */
  ctx.registerSummary({
    id: "workflow-retention",
    label: "Automation logs",
    icon: "bolt",
    opens: "workflows",
    requires: READ,
    load: async (organizationId) => {
      const [kept] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(runs)
        .where(eq(runs.organizationId, organizationId));
      const backlog = await owed(organizationId);
      return [
        { label: "Runs kept", value: kept?.n ?? 0, kind: "count" as const },
        {
          label: "Past the window",
          value: backlog,
          kind: "count" as const,
          tone: backlog ? ("bad" as const) : ("plain" as const),
        },
      ];
    },
  });
}
