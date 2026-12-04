import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, isNull, lte, schema } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { asFlag } from "@sentrello/db/request-values";
import {
  anchorFrom,
  nextRun as coreNextRun,
} from "@sentrello/db/subscriptions";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  type ProOnly,
  asDayOrNothing,
  asStoredWhole,
  refuseUnwritable,
} from "./helpers";
import { copyProject, isUuid, ownedProject } from "./projects";
import { project, projectSchedule } from "./schema";

/**
 * A job that comes round again.
 *
 * The audit's gap, in its own words: templates exist and scheduling them does
 * not. A maintenance visit every month, a quarterly review, an annual service
 * — the firm copies the same plan by hand each time and picks the dates again.
 *
 * It is deliberately thin. A schedule holds which project to copy and how
 * often, and the copying is `copyProject`, the same function the "start a new
 * job from this one" button calls. A second implementation would be a second
 * set of rules about which dates move and who gets assigned, and the two would
 * agree right up until they did not.
 */

/**
 * The next run after `from`, `months` months or `weeks` weeks on, on the day
 * of the month `anchor` stands for: a stored `anchorDay`, or a date.
 *
 * Core's arithmetic, in the dates and units a schedule here is kept in, so a
 * project schedule and a recurring invoice set up on the same day keep the
 * same days. Stepping from the last run alone put a job set up on the 31st on
 * the 28th in February and then on the 28th of every month after it; with the
 * anchor it is 31 January, 28 February, 31 March, 30 April.
 *
 * A schedule keeps its day in `anchorDay`, written whenever somebody picks its
 * date. One from before that column has none, and steps from its next date as
 * it always did.
 */
export function nextRun(
  from: string,
  every: { months?: number | null; weeks?: number | null },
  anchor?: number | string | null,
): string {
  return coreNextRun(
    new Date(`${from}T00:00:00Z`),
    every.months ? "monthly" : "weekly",
    every.months ?? every.weeks ?? 1,
    typeof anchor === "number"
      ? anchorFrom(anchor)
      : anchor
        ? new Date(`${anchor}T00:00:00Z`)
        : null,
  )
    .toISOString()
    .slice(0, 10);
}

/** The day a `YYYY-MM-DD` date falls on, which is what a schedule keeps. */
function dayOfMonth(on: string): number {
  return Number(on.slice(8, 10));
}

/**
 * The key each run's job is given: the template's, then the date.
 *
 * The date is what makes one run's key different from the next, and the key
 * has to be unique to the business — so this is also the check that a run has
 * not already happened.
 *
 * Trimmed to fit, which is the whole reason this is a function. A key may not
 * exceed twelve characters, the stamp takes seven of them, and nothing was
 * subtracting the one from the other: a template called KITCHEN generated
 * KITCHEN-261001, `readKey` refused it as too long, and the schedule advanced
 * anyway. Every monthly job on any template with a key longer than five
 * characters silently produced nothing, for ever, and the only record was a
 * `skipped` line in the job's return value that nothing reads.
 */
export function runKey(templateKey: string, on: string): string {
  const stamp = on.replaceAll("-", "").slice(2);
  // Worked out from the limit rather than written as 5, so changing either
  // end of this cannot quietly reintroduce the bug.
  const room = 12 - stamp.length - 1;
  return `${templateKey.slice(0, room)}-${stamp}`;
}

/**
 * Every schedule due on or before `today`, made into jobs.
 *
 * Exported so the job and its test call the same thing, and so a business can
 * be caught up after an instance was off for a week: a schedule two runs
 * behind produces both, because `nextOn` advances one step at a time from
 * where it was rather than being reset to today. A monthly visit does not stop
 * being owed because nobody's server was on.
 */
export async function runDueSchedules(
  today: string,
  organizationId?: string,
): Promise<{
  made: number;
  skipped: { scheduleId: string; reason: string }[];
}> {
  let made = 0;
  const skipped: { scheduleId: string; reason: string }[] = [];

  // A bound, so a schedule that somehow cannot advance cannot spin here.
  for (let pass = 0; pass < 50; pass++) {
    const due = await db
      .select()
      .from(projectSchedule)
      .where(
        and(
          isNull(projectSchedule.pausedAt),
          lte(projectSchedule.nextOn, today),
          organizationId
            ? eq(projectSchedule.organizationId, organizationId)
            : undefined,
        ),
      )
      .limit(200);
    if (!due.length) break;

    for (const row of due) {
      const [source] = await db
        .select({ key: project.key, name: project.name })
        .from(project)
        .where(
          and(
            eq(project.organizationId, row.organizationId),
            eq(project.id, row.templateProjectId),
          ),
        )
        .limit(1);

      /**
       * A schedule whose template has been deleted is paused, not dropped.
       *
       * Deleting it would take the cadence with it, and the business would
       * find out only by noticing a job that never appeared. Paused, it shows
       * on the screen with its template missing, which is a question somebody
       * can answer.
       */
      if (!source) {
        await db
          .update(projectSchedule)
          .set({ pausedAt: new Date() })
          .where(eq(projectSchedule.id, row.id));
        skipped.push({ scheduleId: row.id, reason: "its template has gone" });
        continue;
      }

      // A schedule runs unattended: the date is what makes each run's key its
      // own, and it is in the name too so a list of jobs reads as a list of
      // dates rather than a list of copies.
      const on = row.nextOn;
      const copy = await copyProject(
        row.organizationId,
        row.templateProjectId,
        {
          key: runKey(source.key, on),
          name: `${source.name} — ${on}`,
          startsOn: on,
        },
      );

      if (!copy.ok) {
        skipped.push({ scheduleId: row.id, reason: copy.error });
        /**
         * A clash means this run already exists — somebody made it by hand, or
         * a previous pass got this far and died. Move on rather than stopping
         * every other business's schedules.
         *
         * Anything else means this schedule cannot run at all, and advancing
         * past it repeats that next month with nobody told: a key the copy
         * refused did exactly that, silently, every month, for the life of the
         * schedule. Paused instead, which puts it on the screen beside the one
         * whose template has gone — the same situation and the same answer.
         */
        if (copy.status !== 409) {
          await db
            .update(projectSchedule)
            .set({ pausedAt: new Date() })
            .where(eq(projectSchedule.id, row.id));
          continue;
        }
      } else {
        made++;
      }

      await db
        .update(projectSchedule)
        .set({
          lastRunOn: on,
          nextOn: nextRun(
            on,
            { months: row.everyMonths, weeks: row.everyWeeks },
            row.anchorDay,
          ),
        })
        .where(eq(projectSchedule.id, row.id));
    }
  }

  return { made, skipped };
}

/** Written by the schedule itself, on a create and an edit alike. */
const SCHEDULE_UNWRITABLE = {
  anchorDay: "follows nextOn — send that",
  lastRunOn: "is set by the run",
};

export function registerRecurring(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * Once a day, early. A schedule is a date, not a time.
   */
  ctx.registerJob({
    name: "projects-recurring",
    cron: "10 2 * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "pro-projects" })) {
        return { skipped: "not entitled" };
      }
      /*
       * Each business's own today. The UTC day is tomorrow from five or six
       * in the evening across the US, and this runs at ten past two on a
       * server's clock — so a schedule due on the 9th made its job on the
       * evening of the 8th.
       */
      const now = new Date();
      const orgs = await db
        .selectDistinct({ id: projectSchedule.organizationId })
        .from(projectSchedule)
        .where(isNull(projectSchedule.pausedAt));
      const done = {
        made: 0,
        skipped: [] as { scheduleId: string; reason: string }[],
      };
      for (const { id } of orgs) {
        const today = dayIn(now, await timezoneFor(id))
          .toISOString()
          .slice(0, 10);
        const run = await runDueSchedules(today, id);
        done.made += run.made;
        done.skipped.push(...run.skipped);
      }
      return done;
    },
  });

  ctx.app.get(
    "/api/projects/schedules",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select({
          schedule: projectSchedule,
          templateName: project.name,
          templateKey: project.key,
        })
        .from(projectSchedule)
        .leftJoin(
          project,
          and(
            eq(project.id, projectSchedule.templateProjectId),
            eq(project.organizationId, projectSchedule.organizationId),
          ),
        )
        .where(eq(projectSchedule.organizationId, orgId))
        .orderBy(projectSchedule.nextOn);
      return c.json({ schedules: rows });
    },
  );

  ctx.app.post(
    "/api/projects/schedules",
    requireSession(),
    requirePermission({ projects: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      refuseUnwritable(body, SCHEDULE_UNWRITABLE);
      const source = await ownedProject(orgId, body.templateProjectId);
      if (!source) return c.json({ error: "unknown project" }, 400);

      const nextOn = asDayOrNothing(body.nextOn, "nextOn");
      if (!nextOn) {
        return c.json({ error: "when should the first one start?" }, 400);
      }

      const months = asStoredWhole(body.everyMonths, "everyMonths", 0);
      const weeks = asStoredWhole(body.everyWeeks, "everyWeeks", 0);
      // One or the other, and a positive whole number of them. "Every 0
      // months" is a schedule that runs for ever on the same day.
      const monthly = Number.isInteger(months) && months > 0;
      const weekly = Number.isInteger(weeks) && weeks > 0;
      if (monthly === weekly) {
        return c.json({ error: "say every so many weeks or months" }, 400);
      }

      const [row] = await db
        .insert(projectSchedule)
        .values({
          organizationId: orgId,
          templateProjectId: source.id,
          everyMonths: monthly ? months : null,
          everyWeeks: weekly ? weeks : null,
          nextOn,
          anchorDay: dayOfMonth(nextOn),
        })
        .returning();
      return c.json({ schedule: row }, 201);
    },
  );

  ctx.app.patch(
    "/api/projects/schedules/:scheduleId",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("scheduleId") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      refuseUnwritable(body, {
        ...SCHEDULE_UNWRITABLE,
        templateProjectId:
          "stays the job the schedule was made from — schedule the other one instead",
      });

      const set: Record<string, unknown> = {};
      /*
       * How often, read as the create reads it: one of the two, a positive
       * whole number of it. Sending one replaces the other, so a monthly visit
       * becomes a fortnightly one with `everyWeeks: 2` alone. Only creation
       * read these, so a schedule set up at the wrong rhythm answered 200 to
       * every correction and kept it.
       */
      if (body.everyMonths !== undefined || body.everyWeeks !== undefined) {
        const months = asStoredWhole(body.everyMonths, "everyMonths", 0);
        const weeks = asStoredWhole(body.everyWeeks, "everyWeeks", 0);
        if (months > 0 === weeks > 0 || months < 0 || weeks < 0) {
          return c.json({ error: "say every so many weeks or months" }, 400);
        }
        set.everyMonths = months > 0 ? months : null;
        set.everyWeeks = weeks > 0 ? weeks : null;
      }
      if (body.paused !== undefined) {
        set.pausedAt = asFlag(body.paused, "paused") ? new Date() : null;
      }
      // A real day or a refusal naming it: the shape check let the 30th of
      // February through to the column, which answered with a 500.
      const nextOn = asDayOrNothing(body.nextOn, "nextOn");
      if (nextOn !== null) {
        set.nextOn = nextOn;
        set.anchorDay = dayOfMonth(nextOn);
      }
      /*
       * Turned back on, it picks up at its next date on or after today.
       *
       * A paused schedule keeps its place, and the daily run then caught up
       * one job per missed period: paused in March and resumed in July, a
       * monthly visit made March, April, May and June's jobs at once, for
       * months the business had stopped it for. A date sent with the resume
       * is the business saying where to start, and wins.
       */
      if (set.pausedAt === null && nextOn === null) {
        const [was] = await db
          .select()
          .from(projectSchedule)
          .where(
            and(
              eq(projectSchedule.organizationId, orgId),
              eq(projectSchedule.id, id),
            ),
          )
          .limit(1);
        if (was?.pausedAt) {
          const today = dayIn(new Date(), await timezoneFor(orgId))
            .toISOString()
            .slice(0, 10);
          const every = { months: was.everyMonths, weeks: was.everyWeeks };
          let at = was.nextOn;
          for (let i = 0; at < today && i < 1000; i++) {
            at = nextRun(at, every, was.anchorDay ?? was.nextOn);
          }
          set.nextOn = at;
        }
      }
      if (!Object.keys(set).length) return c.json({ updated: 0 });

      const [row] = await db
        .update(projectSchedule)
        .set(set)
        .where(
          and(
            eq(projectSchedule.organizationId, orgId),
            eq(projectSchedule.id, id),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ schedule: row });
    },
  );

  ctx.app.delete(
    "/api/projects/schedules/:scheduleId",
    requireSession(),
    requirePermission({ projects: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("scheduleId") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const [row] = await db
        .delete(projectSchedule)
        .where(
          and(
            eq(projectSchedule.organizationId, orgId),
            eq(projectSchedule.id, id),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      // The jobs it made stay: they are ordinary projects, and some of them
      // have hours on them.
      return c.json({ deleted: true });
    },
  );
}
