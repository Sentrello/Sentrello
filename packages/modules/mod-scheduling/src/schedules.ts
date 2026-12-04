import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray, ne, schema } from "@sentrello/db";
import {
  RequestFieldError,
  asFlag,
  asTextOrNothing,
  asWholeNumberOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ModuleOnly, isValidTimeZone, refuseUnwritable } from "./helpers";
import {
  dateOverrides,
  scheduleIntervals,
  schedules,
  serviceHosts,
  services,
} from "./schema";

/**
 * When somebody is available, held apart from what they do.
 *
 * The reference's best idea, and the one this module was missing: hours belong to a
 * schedule, a schedule is named and reusable, and an event type points at one.
 * A business does not have a single set of opening hours — consultations are
 * Tuesday and Thursday mornings, site visits are all day Friday — and hours
 * attached to the business itself can only ever say one thing.
 *
 * A service with no schedule keeps using the business's opening hours, exactly
 * as before, so nothing has to be migrated for an instance that never opens
 * this screen.
 */

/** "09:00", and nothing else. A time somebody typed is a time somebody typed. */
export function validTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed) ? trimmed : null;
}

/** "2026-12-24", and a real date rather than the 31st of February. */
export function validDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== trimmed
    ? null
    : trimmed;
}

export interface IntervalInput {
  weekday?: unknown;
  startsAt?: unknown;
  endsAt?: unknown;
}

/**
 * The week, checked.
 *
 * Refused rather than repaired, because a schedule quietly corrected is a
 * schedule that books somebody at a time they did not agree to. The one thing
 * that is corrected is order: intervals come back sorted, so a day reads the
 * way somebody would say it.
 */
export function parseIntervals(input: unknown): {
  error?: string;
  intervals?: { weekday: number; startsAt: string; endsAt: string }[];
} {
  if (!Array.isArray(input)) return { error: "hours must be a list" };

  const intervals: { weekday: number; startsAt: string; endsAt: string }[] = [];
  for (const raw of input as IntervalInput[]) {
    // `Number([])` is 0, which was a Sunday nobody asked for.
    const weekday = asWholeNumberOrNothing(raw?.weekday, "weekday") ?? -1;
    if (weekday < 0 || weekday > 6) {
      return { error: "a weekday is 0 (Sunday) to 6 (Saturday)" };
    }
    const startsAt = validTime(raw.startsAt);
    const endsAt = validTime(raw.endsAt);
    if (!startsAt || !endsAt) return { error: "times look like 09:00" };
    // A window that ends before it starts is a typo, and one that ends when it
    // starts offers nothing; both are worth saying rather than storing.
    if (endsAt <= startsAt) {
      return { error: `${startsAt}–${endsAt} ends before it starts` };
    }
    intervals.push({ weekday, startsAt, endsAt });
  }

  intervals.sort(
    (a, b) => a.weekday - b.weekday || a.startsAt.localeCompare(b.startsAt),
  );

  /**
   * Two windows on one day may not overlap.
   *
   * "9–12 and 2–5" is a lunch break; "9–12 and 11–5" is somebody who has
   * typed the wrong number, and the slots it produces would be offered twice.
   */
  for (let i = 1; i < intervals.length; i += 1) {
    const previous = intervals[i - 1];
    const current = intervals[i];
    if (
      previous &&
      current &&
      previous.weekday === current.weekday &&
      current.startsAt < previous.endsAt
    ) {
      return {
        error: `${current.startsAt} starts before ${previous.endsAt} has finished`,
      };
    }
  }

  return { intervals };
}

/**
 * Whose a schedule is.
 *
 * `undefined` means the caller said nothing and the column is left alone;
 * `null` means the business's own, which is a real answer. Anything else is
 * checked against this organization's membership before it is stored — the
 * route used to take whatever string it was handed, and a schedule belonging
 * to somebody who does not work here is a set of hours nobody can account for.
 */
async function ownerFrom(
  orgId: string,
  given: unknown,
): Promise<string | null | undefined | "unknown"> {
  if (given === undefined) return undefined;
  if (given === null || given === "") return null;
  // Anything else is not somebody: it used to clear the owner and answer 200.
  if (typeof given !== "string") return "unknown";
  const [member] = await db
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, given),
      ),
    )
    .limit(1);
  return member ? member.userId : "unknown";
}

/** Exactly one default, so a new event type has one answer. */
async function makeOnlyDefault(orgId: string, id: string): Promise<void> {
  await db
    .update(schedules)
    .set({ isDefault: false })
    .where(and(eq(schedules.organizationId, orgId), ne(schedules.id, id)));
  await db
    .update(schedules)
    .set({ isDefault: true })
    .where(eq(schedules.id, id));
}

export function registerSchedules(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/scheduling/schedules",
    requireSession(),
    requirePermission({ scheduling: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schedules)
        .where(eq(schedules.organizationId, orgId))
        .orderBy(asc(schedules.name));

      const [intervals, exceptions] = rows.length
        ? await Promise.all([
            db
              .select()
              .from(scheduleIntervals)
              .where(
                inArray(
                  scheduleIntervals.scheduleId,
                  rows.map((r) => r.id),
                ),
              )
              .orderBy(
                asc(scheduleIntervals.weekday),
                asc(scheduleIntervals.startsAt),
              ),
            db
              .select()
              .from(dateOverrides)
              .where(
                inArray(
                  dateOverrides.scheduleId,
                  rows.map((r) => r.id),
                ),
              )
              .orderBy(asc(dateOverrides.onDate)),
          ])
        : [[], []];

      return c.json({
        schedules: rows.map((schedule) => ({
          ...schedule,
          intervals: intervals.filter((i) => i.scheduleId === schedule.id),
          overrides: exceptions.filter((o) => o.scheduleId === schedule.id),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/scheduling/schedules",
    requireSession(),
    requirePermission({ scheduling: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "a schedule needs a name" }, 400);

      const checked = parseIntervals(body.intervals ?? []);
      if (checked.error) return c.json({ error: checked.error }, 400);

      /*
       * A zone this runtime does not know is not a wrong label.
       *
       * `Intl.DateTimeFormat` throws on it, and every slot the engine works
       * out goes through one — so a typo here empties the booking page and
       * the reason is a stack trace. Refused where it is typed, the way the
       * business's own timezone has always been. It went unchecked while
       * nothing could set it; the Schedules tab can, as of 2026-09-27.
       */
      const zone = asTextOrNothing(body.timeZone, "timeZone")?.trim() || null;
      if (zone && !isValidTimeZone(zone)) {
        return c.json({ error: `unknown timezone: ${zone}` }, 400);
      }

      const owner = await ownerFrom(orgId, body.ownerUserId);
      if (owner === "unknown")
        return c.json({ error: "not a member here" }, 400);

      const [schedule] = await db
        .insert(schedules)
        .values({
          organizationId: orgId,
          name,
          timeZone: zone,
          ownerUserId: owner === "unknown" ? null : (owner ?? null),
          isDefault: asFlag(body.isDefault, "isDefault", false),
        })
        .returning();
      if (!schedule) throw new Error("schedule insert returned no row");

      if (checked.intervals?.length) {
        await db.insert(scheduleIntervals).values(
          checked.intervals.map((interval) => ({
            scheduleId: schedule.id,
            ...interval,
          })),
        );
      }

      if (schedule.isDefault) await makeOnlyDefault(orgId, schedule.id);

      return c.json({ schedule }, 201);
    },
  );

  /** The week, replaced as a whole: a day removed is a day nobody works. */
  ctx.app.put(
    "/api/scheduling/schedules/:id/hours",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [schedule] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.organizationId, orgId)))
        .limit(1);
      if (!schedule) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        intervals?: unknown;
      };
      /*
       * The whole week, so it has to be sent. A body without it read as an
       * empty week: every day closed, every hour deleted, and a 200 for a
       * request that may only have meant to save something else. An empty
       * list is still how a schedule closes every day.
       */
      if (body.intervals === undefined) {
        throw new RequestFieldError(
          "intervals",
          "intervals is the whole week — send [] to close every day",
        );
      }
      const checked = parseIntervals(body.intervals);
      if (checked.error) return c.json({ error: checked.error }, 400);

      await db
        .delete(scheduleIntervals)
        .where(eq(scheduleIntervals.scheduleId, id));
      if (checked.intervals?.length) {
        await db.insert(scheduleIntervals).values(
          checked.intervals.map((interval) => ({
            scheduleId: id,
            ...interval,
          })),
        );
      }

      return c.json({ intervals: checked.intervals ?? [] });
    },
  );

  /** Christmas Eve, a half-day, the Saturday somebody is opening specially. */
  ctx.app.post(
    "/api/scheduling/schedules/:id/overrides",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [schedule] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.organizationId, orgId)))
        .limit(1);
      if (!schedule) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const onDate = validDate(body.onDate);
      if (!onDate)
        return c.json({ error: "a date looks like 2026-12-24" }, 400);

      const closed = asFlag(body.closed, "closed", false);
      const startsAt = closed ? null : validTime(body.startsAt);
      const endsAt = closed ? null : validTime(body.endsAt);
      if (!closed && (!startsAt || !endsAt)) {
        return c.json({ error: "either close the day or give it hours" }, 400);
      }
      if (startsAt && endsAt && endsAt <= startsAt) {
        return c.json({ error: "it ends before it starts" }, 400);
      }

      const [override] = await db
        .insert(dateOverrides)
        .values({ scheduleId: id, onDate, closed, startsAt, endsAt })
        .returning();
      return c.json({ override }, 201);
    },
  );

  /**
   * Correcting one.
   *
   * A schedule could be made and deleted and nothing in between. Its name was
   * whatever was typed the first time, it belonged to nobody for ever, and the
   * business that picked the wrong default when it had one schedule was stuck
   * with it once it had four. Deleting and rebuilding loses the week and every
   * exception on it, which is the part that took the work.
   */
  ctx.app.patch(
    "/api/scheduling/schedules/:id",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [existing] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.organizationId, orgId)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      // The read answers with the week and its exceptions beside the name;
      // each has its own route, and sent here they were answered 200 and
      // left as they were.
      refuseUnwritable(body, {
        intervals: "are saved with PUT /api/scheduling/schedules/:id/hours",
        overrides:
          "are added and removed at /api/scheduling/schedules/:id/overrides",
      });

      /*
       * Demoting the only default is refused rather than obeyed: a business
       * with no default is one where a new event type has nothing to point at.
       *
       * Asked before anything is written. It used to be asked after the name
       * and the owner had been saved, so the refusal arrived having kept half
       * the request.
       */
      const makeDefault = asFlag(body.isDefault, "isDefault", false);
      if (!asFlag(body.isDefault, "isDefault", true) && existing.isDefault) {
        return c.json(
          { error: "promote another schedule instead of leaving none" },
          400,
        );
      }

      const changes: Partial<typeof schedules.$inferInsert> = {};

      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim().slice(0, 60);
        if (!name) return c.json({ error: "a schedule needs a name" }, 400);
        changes.name = name;
      }

      if (body.timeZone !== undefined) {
        const zone = asText(body.timeZone, "timeZone").trim();
        // See the POST: an unknown zone is an empty booking page, not a
        // cosmetic mistake.
        if (zone && !isValidTimeZone(zone)) {
          return c.json({ error: `unknown timezone: ${zone}` }, 400);
        }
        changes.timeZone = zone || null;
      }

      const owner = await ownerFrom(orgId, body.ownerUserId);
      if (owner === "unknown")
        return c.json({ error: "not a member here" }, 400);
      if (owner !== undefined) changes.ownerUserId = owner;

      if (Object.keys(changes).length) {
        await db.update(schedules).set(changes).where(eq(schedules.id, id));
      }

      // Promoting one demotes the rest.
      if (makeDefault) await makeOnlyDefault(orgId, id);

      const [schedule] = await db
        .select()
        .from(schedules)
        .where(eq(schedules.id, id))
        .limit(1);
      return c.json({ schedule });
    },
  );

  ctx.app.delete(
    "/api/scheduling/schedules/:id/overrides/:overrideId",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [schedule] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.organizationId, orgId)))
        .limit(1);
      if (!schedule) return c.json({ error: "not found" }, 404);

      await db
        .delete(dateOverrides)
        .where(
          and(
            eq(dateOverrides.id, c.req.param("overrideId") ?? ""),
            eq(dateOverrides.scheduleId, id),
          ),
        );
      return c.json({ deleted: true });
    },
  );

  ctx.app.delete(
    "/api/scheduling/schedules/:id",
    requireSession(),
    requirePermission({ scheduling: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [schedule] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.organizationId, orgId)))
        .limit(1);
      if (!schedule) return c.json({ error: "not found" }, 404);

      /**
       * Not while something is booked against it.
       *
       * Deleting it would silently move those services back to the business's
       * opening hours — a wider window than somebody chose, and the first they
       * would know is a booking on a day they do not work.
       */
      const [inUse] = await db
        .select({ id: services.id })
        .from(services)
        .where(
          and(eq(services.organizationId, orgId), eq(services.scheduleId, id)),
        )
        .limit(1);
      if (inUse) {
        return c.json({ error: "services still use this schedule" }, 409);
      }
      // And not while a host keeps their hours on it: the slot engine reads a
      // host's own schedule first, and with it gone that host fell back to the
      // opening hours just the same.
      const [hostOnIt] = await db
        .select({ id: serviceHosts.id })
        .from(serviceHosts)
        .where(
          and(
            eq(serviceHosts.organizationId, orgId),
            eq(serviceHosts.scheduleId, id),
          ),
        )
        .limit(1);
      if (hostOnIt) {
        return c.json(
          { error: "a host still keeps their hours on this schedule" },
          409,
        );
      }

      await db
        .delete(scheduleIntervals)
        .where(eq(scheduleIntervals.scheduleId, id));
      await db.delete(dateOverrides).where(eq(dateOverrides.scheduleId, id));
      await db.delete(schedules).where(eq(schedules.id, id));
      return c.json({ deleted: true });
    },
  );
}
