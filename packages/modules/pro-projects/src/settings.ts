import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, sql } from "@sentrello/db";
import {
  asFlag,
  asList,
  asWholeNumber,
  noughtOrMore,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type Calendar, DEFAULT_CALENDAR } from "./calendar";
import { asDayOrNothing, asStoredWhole, refuseUnwritable } from "./helpers";
import { priceMinutes, unbilledHour } from "./money";
import { ownedMember, ownedProject } from "./projects";
import { hourlyRate, taskStatus, timeEntry, workingDays } from "./schema";

/**
 * The columns a new project starts with.
 *
 * A project created with no statuses has a board with no columns, which reads
 * as broken rather than empty. These are a starting point somebody renames on
 * the first day — a builder's board says Quoted, Booked, On site, Snagging —
 * not a workflow anybody is stuck with.
 */
export const DEFAULT_STATUSES = [
  { label: "To do", isClosed: false },
  { label: "In progress", isClosed: false },
  { label: "Blocked", isClosed: false },
  { label: "Done", isClosed: true },
];

/**
 * The business's working week, or the default if it has never said.
 *
 * Read on every scheduling calculation, so it is one indexed read by primary
 * key and nothing more.
 */
export async function calendarFor(orgId: string): Promise<Calendar> {
  const [row] = await db
    .select()
    .from(workingDays)
    .where(eq(workingDays.organizationId, orgId))
    .limit(1);
  if (!row) return DEFAULT_CALENDAR;
  return {
    weekdays: row.weekdays?.length ? row.weekdays : DEFAULT_CALENDAR.weekdays,
    holidays: row.holidays ?? [],
  };
}

/**
 * What an hour of somebody's time cost on a given day.
 *
 * The most recent rate that had already started by `on`. Dated because a rate
 * rise in April must not rewrite what March cost.
 *
 * Falls back to the business default, which is the row with no user against it.
 */
export async function rateFor(
  orgId: string,
  userId: string,
  on: string,
): Promise<{ costCents: number; chargeCents: number }> {
  const rows = await db
    .select()
    .from(hourlyRate)
    .where(eq(hourlyRate.organizationId, orgId));
  return rateIn(rows, userId, on);
}

function rateIn(
  rows: (typeof hourlyRate.$inferSelect)[],
  userId: string,
  on: string,
): { costCents: number; chargeCents: number } {
  const applicable = (id: string) =>
    rows
      .filter((r) => r.userId === id && r.validFrom <= on)
      // Latest start that is still in the past, which is the rate in force.
      .sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))[0];

  const own = applicable(userId);
  const fallback = applicable("*");
  const rate = own ?? fallback;
  return {
    costCents: rate?.costCents ?? 0,
    chargeCents: rate?.chargeCents ?? 0,
  };
}

/**
 * Hours logged before anybody had a rate for them, priced now that one exists.
 *
 * Logging an hour prices it at nought when there is no rate in force on its
 * day, because a timesheet must never be refused for an empty rate card. That
 * price was frozen like any other, so a rate dated earlier and added later
 * never reached those hours: three were billed at nothing, and the invoice
 * averaged them in with the priced one and printed a quarter of the real rate.
 *
 * Only unbilled hours that carry nothing at all are touched. An hour with a
 * price kept it on purpose (a rate rise must not rewrite last month), and an
 * hour on a live invoice is what the customer was sent.
 */
export async function priceUnpricedHours(orgId: string, projectId?: string) {
  const unpriced = await db
    .select()
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.organizationId, orgId),
        projectId ? eq(timeEntry.projectId, projectId) : undefined,
        sql`coalesce(${timeEntry.costCents}, 0) = 0`,
        sql`coalesce(${timeEntry.chargeCents}, 0) = 0`,
        unbilledHour,
      ),
    );
  if (!unpriced.length) return;
  const rows = await db
    .select()
    .from(hourlyRate)
    .where(eq(hourlyRate.organizationId, orgId));
  for (const entry of unpriced) {
    const rate = rateIn(rows, entry.userId, entry.spentOn);
    const costCents = priceMinutes(rate.costCents, entry.minutes);
    const chargeCents = entry.billable
      ? priceMinutes(rate.chargeCents, entry.minutes)
      : 0;
    if (!costCents && !chargeCents) continue;
    // Asked again by the write, so an hour invoiced or edited since the read
    // above keeps what it has.
    await db
      .update(timeEntry)
      .set({ costCents, chargeCents, updatedAt: new Date() })
      .where(
        and(
          eq(timeEntry.id, entry.id),
          eq(timeEntry.organizationId, orgId),
          sql`coalesce(${timeEntry.costCents}, 0) = 0`,
          sql`coalesce(${timeEntry.chargeCents}, 0) = 0`,
          unbilledHour,
        ),
      );
  }
}

export function registerCalendarSettings(ctx: ModuleContext) {
  ctx.app.get(
    "/api/projects/settings/calendar",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({ calendar: await calendarFor(orgId) });
    },
  );

  ctx.app.put(
    "/api/projects/settings/calendar",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;

      /*
       * Each day read, or the request refused by name. Both lists dropped what
       * they could not read and saved the rest, so a holiday sent as
       * "Christmas" vanished and the PUT answered 200 with the business open
       * that day; `Number([])` made an empty entry Sunday.
       */
      const weekdays =
        body.weekdays === undefined || body.weekdays === null
          ? DEFAULT_CALENDAR.weekdays
          : [
              ...new Set(
                asList(body.weekdays, "weekdays").map((d, i) => {
                  const day = asWholeNumber(d, `weekdays[${i}]`);
                  if (day < 0 || day > 6) {
                    throw new RequestFieldError(
                      `weekdays[${i}]`,
                      `weekdays[${i}] has to be a day of the week, 0 for Sunday to 6 for Saturday`,
                    );
                  }
                  return day;
                }),
              ),
            ];
      /**
       * A week with no working days in it is refused here rather than guarded
       * for ever afterwards. Every duration calculation walks forward until it
       * lands on a working day; a business that cleared its whole week would
       * otherwise turn every one of them into a loop.
       */
      if (!weekdays.length) {
        return c.json(
          { error: "the business has to work at least one day a week" },
          400,
        );
      }

      const holidays = [
        ...new Set(
          asList(body.holidays ?? [], "holidays").map((d, i) => {
            const day = asDayOrNothing(d, `holidays[${i}]`);
            if (!day) {
              throw new RequestFieldError(
                `holidays[${i}]`,
                `holidays[${i}] has to be a date written 2026-12-25`,
              );
            }
            return day;
          }),
        ),
      ].sort();

      await db
        .insert(workingDays)
        .values({ organizationId: orgId, weekdays, holidays })
        .onConflictDoUpdate({
          target: workingDays.organizationId,
          set: { weekdays, holidays, updatedAt: new Date() },
        });

      return c.json({ calendar: { weekdays, holidays } });
    },
  );

  /**
   * One shut day taken back off.
   *
   * The screen could add a day and had nothing to remove one with, so a bank
   * holiday typed into the wrong year sat in every plan for good. A route of
   * its own rather than a smaller list sent to the PUT: removing a day should
   * not mean sending the whole week back and hoping nobody changed it since.
   *
   * Removed in the statement that reads it, so a day added in another tab
   * meanwhile is not lost. Gone already is still a success — the business is
   * no longer shut that day, which is what was asked.
   */
  ctx.app.delete(
    "/api/projects/settings/calendar/holidays/:day",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const day = c.req.param("day") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        return c.json({ error: "give the day as YYYY-MM-DD" }, 400);
      }
      await db
        .update(workingDays)
        .set({
          holidays: sql`${workingDays.holidays} - ${day}::text`,
          updatedAt: new Date(),
        })
        .where(eq(workingDays.organizationId, orgId));
      return c.json({ calendar: await calendarFor(orgId) });
    },
  );

  /** The rate card. `*` as the user id is the business's default. */
  ctx.app.get(
    "/api/projects/settings/rates",
    requireSession(),
    requirePermission({ projects: ["budget"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(hourlyRate)
        .where(eq(hourlyRate.organizationId, orgId))
        .orderBy(hourlyRate.userId, hourlyRate.validFrom);
      return c.json({ rates: rows });
    },
  );

  ctx.app.post(
    "/api/projects/settings/rates",
    requireSession(),
    requirePermission({ projects: ["budget"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;

      /**
       * Whose rate this is. `*` is the business default and is not a person.
       *
       * Anything else has to be somebody who works here: a rate card row
       * against a stranger's id is money set aside for a person this business
       * cannot assign work to, and it would price budgets and hours that can
       * never be theirs.
       */
      const asked = asText(body.userId, "userId", "*");
      const userId = asked === "*" ? "*" : await ownedMember(orgId, asked);
      if (!userId) return c.json({ error: "nobody here has that id" }, 400);

      const validFrom = asDayOrNothing(body.validFrom, "validFrom");
      if (!validFrom) {
        return c.json({ error: "say which day the rate starts" }, 400);
      }
      const costCents = asStoredWhole(body.costCents, "costCents");
      const chargeCents = asStoredWhole(body.chargeCents, "chargeCents");
      for (const [name, value] of [
        ["cost", costCents],
        ["charge", chargeCents],
      ] as const) {
        if (!Number.isInteger(value) || value < 0) {
          return c.json(
            { error: `the ${name} must be a whole number of cents` },
            400,
          );
        }
      }

      const [row] = await db
        .insert(hourlyRate)
        .values({
          organizationId: orgId,
          userId,
          validFrom,
          costCents,
          chargeCents,
        })
        .onConflictDoUpdate({
          target: [
            hourlyRate.organizationId,
            hourlyRate.userId,
            hourlyRate.validFrom,
          ],
          set: { costCents, chargeCents },
        })
        .returning();
      await priceUnpricedHours(orgId);
      return c.json({ rate: row }, 201);
    },
  );

  /** The columns of one project's board. */
  ctx.app.get(
    "/api/projects/:id/statuses",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const rows = await db
        .select()
        .from(taskStatus)
        .where(
          and(
            eq(taskStatus.organizationId, orgId),
            eq(taskStatus.projectId, found.id),
          ),
        )
        .orderBy(taskStatus.position);
      return c.json({ statuses: rows });
    },
  );

  ctx.app.post(
    "/api/projects/:id/statuses",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      const label = asText(body.label, "label").trim();
      if (!label) return c.json({ error: "give the column a name" }, 400);

      /**
       * A column with no position asked for goes on the end, counted here.
       *
       * Both sides used to answer this with 0. The board sent
       * `statuses.data?.statuses.length ?? 0`, and a caller that had not read
       * the columns — because the read failed, or had not come back yet — sent
       * 0 for a board that already had one there; the server then defaulted to
       * 0 as well, so nothing anywhere noticed. The new column landed on top
       * of the first, and the order a business arranges its work in is not
       * something to get wrong quietly.
       *
       * Counted rather than guessed, and only when nothing was asked for: a
       * caller that genuinely means position 3 still gets position 3.
       */
      const position =
        body.position === undefined
          ? ((
              await db
                .select({ position: taskStatus.position })
                .from(taskStatus)
                .where(
                  and(
                    eq(taskStatus.organizationId, orgId),
                    eq(taskStatus.projectId, found.id),
                  ),
                )
                .orderBy(desc(taskStatus.position))
                .limit(1)
            )[0]?.position ?? -1) + 1
          : noughtOrMore(asStoredWhole(body.position, "position"), "position");

      const [row] = await db
        .insert(taskStatus)
        .values({
          organizationId: orgId,
          projectId: found.id,
          label,
          position,
          isClosed: asFlag(body.isClosed, "isClosed", false),
        })
        .returning();
      return c.json({ status: row }, 201);
    },
  );

  ctx.app.patch(
    "/api/projects/statuses/:statusId",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, {
        projectId:
          "stays the project whose board the column is on — add one to the other board instead",
      });
      const patch: Record<string, unknown> = {};
      if (body.label !== undefined) {
        const label = asText(body.label, "label").trim();
        if (!label) return c.json({ error: "give the column a name" }, 400);
        patch.label = label;
      }
      if (body.position !== undefined)
        patch.position = noughtOrMore(
          asStoredWhole(body.position, "position"),
          "position",
        );
      if (body.isClosed !== undefined)
        patch.isClosed = asFlag(body.isClosed, "isClosed", false);
      /**
       * Nothing to change is answered, not thrown.
       *
       * Every other patch in this module carries an `updatedAt` so its set is
       * never empty; this one has no such column, and Drizzle refuses an
       * update with no values — so a body with nothing it recognised came back
       * as a 500 from a request that was merely pointless. The schedules route
       * next door already guards the same shape.
       */
      if (!Object.keys(patch).length) {
        return c.json({ error: "say what to change" }, 400);
      }

      const [row] = await db
        .update(taskStatus)
        .set(patch)
        .where(
          and(
            eq(taskStatus.id, c.req.param("statusId") ?? ""),
            eq(taskStatus.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ status: row });
    },
  );
}
