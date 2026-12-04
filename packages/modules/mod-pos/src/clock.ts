import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, gte, inArray, isNull, schema } from "@sentrello/db";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { type Shift, shifts, tickets } from "./schema";

/**
 * Clocking on and off.
 *
 * The till already had a shift and it was the drawer — one person, one box,
 * opened and counted out, with every sale stamped against it. That works until
 * somebody works a floor without ever touching a drawer, which is most of a
 * dining room: a server carrying plates, a chef on the pass, a second person
 * sharing one till on a busy counter. None of them has an open drawer, so none
 * of them has recorded hours, and a business asking who was on last Friday has
 * a list of cash boxes instead of an answer.
 *
 * So this is attendance, and the drawer stays what it is. The two are read
 * together where a question wants both and neither pretends to be the other.
 *
 * **The punch happens at a till.** Which one is recorded, because that is what
 * makes it evidence rather than an assertion, and a clock that can be operated
 * from anywhere is one that gets operated from the car park.
 */

/** The shift this person has open, if any. */
export async function openShiftFor(
  organizationId: string,
  userId: string,
): Promise<Shift | null> {
  const [row] = await db
    .select()
    .from(shifts)
    .where(
      and(
        eq(shifts.organizationId, organizationId),
        eq(shifts.userId, userId),
        isNull(shifts.endedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Whole minutes, which is the unit a timesheet is read in. */
export function minutesWorked(shift: Shift, now = new Date()): number {
  const end = shift.endedAt ?? now;
  return Math.max(
    0,
    Math.round((end.getTime() - shift.startedAt.getTime()) / 60000),
  );
}

export function registerClock(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * On.
   *
   * `pos:sell` and always for the person asking — there is no body naming
   * somebody else, because a till where one person can clock in another is a
   * till where hours are a matter of opinion. A manager fixing a mistake ends a
   * shift rather than starting one for somebody.
   *
   * Already on is answered rather than refused. Pressing it twice is somebody
   * checking whether the first press worked, which is exactly what happens on a
   * screen that has just been carried across a room.
   */
  ctx.app.post(
    "/api/pos/shifts/clock-in",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const userId = c.get("session").user.id;

      const already = await openShiftFor(organizationId, userId);
      if (already) return c.json({ shift: already, already: true });

      const body = (await c.req.json().catch(() => ({}))) as {
        terminalId?: string;
      };
      const [row] = await db
        .insert(shifts)
        .values({
          organizationId,
          userId,
          terminalId: body.terminalId?.trim() || null,
        })
        // Two presses at once both pass the check above; pos_shifts_one_open
        // lets one in, and the other is answered the way a second press is.
        .onConflictDoNothing()
        .returning();
      if (!row) {
        const winner = await openShiftFor(organizationId, userId);
        return c.json({ shift: winner, already: true });
      }
      return c.json({ shift: row });
    },
  );

  /**
   * Off — their own, or somebody else's if you may manage.
   *
   * The second case is not a convenience. A shift left running overnight is the
   * commonest thing that happens to a clock, and a till that could only be
   * punched out by the person who forgot would carry a sixteen-hour Tuesday
   * for ever. Who closed it and why are both recorded, so a timesheet can tell
   * a correction from a day's work.
   */
  ctx.app.post(
    "/api/pos/shifts/clock-out",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const me = c.get("session").user.id;

      const body = (await c.req.json().catch(() => ({}))) as {
        userId?: string;
        note?: string;
      };
      const whose = asText(body.userId, "userId").trim() || me;

      /*
       * Closing somebody else's needs `pos:manage`, checked here rather than on
       * the route.
       *
       * The route has to admit a counter shift, because the ordinary use is
       * somebody punching themselves out. So the higher permission guards the
       * argument instead of the door — and a till where any shift could clock
       * another out is a till where hours are a matter of opinion.
       */
      if (whose !== me) {
        const mayManage = await mayAccess(c.req.raw.headers, {
          pos: ["manage"],
        });
        if (!mayManage) {
          return c.json(
            { error: "only a manager can clock somebody else out" },
            403,
          );
        }
      }

      const shift = await openShiftFor(organizationId, whose);
      if (!shift) return c.json({ error: "they are not clocked in" }, 409);

      const [row] = await db
        .update(shifts)
        .set({
          endedAt: new Date(),
          endedBy: whose === me ? null : me,
          note: whose === me ? null : asText(body.note, "note").trim() || null,
        })
        // Only a shift still running: ten presses at once each re-stamped the
        // end, and the last one's time was the one that stuck.
        .where(and(eq(shifts.id, shift.id), isNull(shifts.endedAt)))
        .returning();
      if (!row) return c.json({ error: "they are not clocked in" }, 409);
      return c.json({
        shift: row,
        minutes: row ? minutesWorked(row) : 0,
      });
    },
  );

  /** Am I on, and since when. */
  ctx.app.get(
    "/api/pos/shifts/current",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const shift = await openShiftFor(
        organizationId,
        c.get("session").user.id,
      );
      return c.json({
        shift,
        minutes: shift ? minutesWorked(shift) : 0,
      });
    },
  );

  /**
   * Hand a table over.
   *
   * A shift ends while its tables are still eating. The ticket stays open and,
   * until now, stayed attached to somebody who had gone home — so the next tip
   * taken on it went to them, and nobody on the floor owned the sale.
   *
   * **Never gated on owning it**, which is the reference's own decision and
   * worth taking for its reasoning: a server covering a colleague's section
   * should not be blocked, and accountability comes from attribution rather
   * than from hiding sales between people who already share a till. `pos:sell`,
   * the permission for working a counter.
   *
   * **Tips already taken do not move.** They belong to whoever earned them, and
   * `pos.tips` carries its own `user_id` written at tender for exactly this
   * reason — so a handover changes who the *next* one goes to and rewrites
   * nothing. A handover that reassigned somebody's evening would be worse than
   * no handover at all.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/server",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const body = (await c.req.json().catch(() => ({}))) as {
        userId?: string;
      };
      /*
       * Taking it is the ordinary case, so no body means "mine".
       *
       * Somebody walks up to a table whose server has gone and takes it. Naming
       * a person is the other half — a manager handing a section over before
       * anybody has walked anywhere.
       */
      const to =
        asText(body.userId, "userId").trim() || c.get("session").user.id;

      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            eq(tickets.id, c.req.param("id")),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (ticket.status !== "open") {
        return c.json(
          { error: "that sale is closed — there is nothing to hand over" },
          409,
        );
      }

      /*
       * A member of this business, checked rather than trusted.
       *
       * Without it a handover could attach a sale — and every tip after it — to
       * a user id from anywhere, which is a tenancy question wearing a typo's
       * clothes.
       */
      const [member] = await db
        .select({ id: schema.member.id })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, organizationId),
            eq(schema.member.userId, to),
          ),
        )
        .limit(1);
      if (!member) {
        return c.json({ error: "that is not somebody who works here" }, 400);
      }

      const [moved] = await db
        .update(tickets)
        .set({ serverId: to })
        .where(eq(tickets.id, ticket.id))
        .returning();
      return c.json({ ticket: moved });
    },
  );

  /**
   * Who is on, and what everybody has worked.
   *
   * `pos:manage` — a timesheet is a payroll document, and a till where a shift
   * can read the floor's hours is a till that publishes them.
   *
   * `days` rather than a date range, because the question somebody actually has
   * at a till is "this week" and a range needs a date picker nobody wants on a
   * tablet. Fourteen at most: a month of punches is a report, and a report
   * belongs where payroll is run rather than beside a cash drawer.
   */
  ctx.app.get(
    "/api/pos/shifts",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const asked = Number(c.req.query("days") ?? 7);
      const days = Number.isFinite(asked)
        ? Math.min(14, Math.max(1, Math.trunc(asked)))
        : 7;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const rows = await db
        .select()
        .from(shifts)
        .where(
          and(
            eq(shifts.organizationId, organizationId),
            gte(shifts.startedAt, since),
          ),
        )
        .orderBy(desc(shifts.startedAt));

      const people = [...new Set(rows.map((r) => r.userId))];
      const named = people.length
        ? await db
            .select({ id: schema.user.id, name: schema.user.name })
            .from(schema.user)
            .where(inArray(schema.user.id, people))
        : [];

      /*
       * Per person, with the open one called out.
       *
       * "Who is on right now" and "what did everybody work this week" are the
       * two questions, and one list answers both — which is why the open shift
       * is a field here rather than a second route.
       */
      const summary = people.map((id) => {
        const theirs = rows.filter((r) => r.userId === id);
        const open = theirs.find((r) => r.endedAt === null) ?? null;
        return {
          userId: id,
          name: named.find((u) => u.id === id)?.name ?? "somebody who has gone",
          /*
           * Their latest shift, so the screen can ask what they did on it.
           *
           * The rows arrive newest first, so this is the one open now when they
           * are on and last night's when they are not — which is the shift
           * somebody standing here is asking about either way.
           */
          shiftId: theirs[0]?.id ?? null,
          minutes: theirs.reduce((n, r) => n + minutesWorked(r), 0),
          shifts: theirs.length,
          onNow: open !== null,
          since: open?.startedAt ?? null,
          terminalId: open?.terminalId ?? null,
        };
      });

      return c.json({
        days,
        people: summary.sort((a, b) =>
          a.onNow === b.onNow ? b.minutes - a.minutes : a.onNow ? -1 : 1,
        ),
      });
    },
  );
}
