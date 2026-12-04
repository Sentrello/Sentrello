import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  db,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { sumCents } from "@sentrello/db/money";
import {
  RequestFieldError,
  asFlag,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { workingDaysBetween } from "./calendar";
import type { ProOnly } from "./helpers";
import { isUuid, ownedProject } from "./projects";
import {
  boardColumn,
  project,
  savedView,
  task,
  taskStatus,
  timeEntry,
} from "./schema";
import { calendarFor } from "./settings";

/**
 * Ways of looking at the same work.
 *
 * The reference keeps queries and boards apart as two kinds of object. They
 * are the same thing stored twice — a filter, a grouping and a shape — so here
 * a view has a `display` and a `groupBy`, and its six board types are values
 * of one field rather than six classes.
 */
export const DISPLAYS = [
  "list",
  "board",
  "gantt",
  "calendar",
  "planner",
] as const;

/**
 * What the columns of a board are.
 *
 * Five derive from something the task already has, which is what makes
 * dropping a card mean something — move it and the field changes. `manual` is
 * the reference's basic board: lists somebody named, where moving a card
 * changes nothing but the order.
 */
export const GROUPINGS = [
  "status",
  "assignee",
  "milestone",
  "subproject",
  "parent",
  "manual",
] as const;

/**
 * Names for a set of user ids.
 *
 * A board columned by person that shows `LZqAXFTyyqVWn0` is a board nobody can
 * read, and the planner listing raw ids is the same screen one worse — it is
 * the answer to "who is over capacity". Resolved in one query rather than one
 * per person.
 *
 * Joined through `member` so it can only ever name somebody who works at this
 * business. It used to read the user table by id alone, which made it the
 * place an unverified assignee id turned into a real person: write a stranger's
 * id onto a task and the board printed their name. The write side refuses that
 * now, and this is the second lock — an id already in the table from before
 * still resolves to nothing rather than to somebody.
 */
export async function namesFor(
  orgId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const real = ids.filter(Boolean);
  if (!real.length) return new Map();
  const rows = await db
    .select({ id: schema.user.id, name: schema.user.name })
    .from(schema.user)
    .innerJoin(schema.member, eq(schema.member.userId, schema.user.id))
    .where(
      and(
        inArray(schema.user.id, real),
        eq(schema.member.organizationId, orgId),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * The task ids a reorder names, or a refusal naming the field.
 *
 * Anything that was not an id was dropped on the way in, so a list with a
 * bad entry in it reordered the rest and answered as though it had all gone.
 * An id this business does not have is still dropped, as before: that is a
 * card deleted since the screen loaded, not a mistake in the request.
 */
function taskIdsFrom(value: unknown): string[] {
  const ids = value ?? [];
  if (!Array.isArray(ids) || !ids.every(isUuid)) {
    throw new RequestFieldError(
      "taskIds",
      "taskIds has to be a list of task ids",
    );
  }
  return ids;
}

export function registerViews(ctx: ModuleContext, proOnly: ProOnly) {
  /**
   * The people who work here, for the pickers on these screens.
   *
   * Every picker in this module asked `/api/users`, which is the Users
   * console's list and sits behind `settings: update`. The default managers
   * policy plans jobs and does not hold that, so the "Who" box on the Time
   * screen offered only "Me", the hours filter only "Everybody", and every
   * name in a task's history was missing — for the person whose job those
   * screens are. Names only; roles, sessions and addresses stay the Users
   * screen's business. Customers are left out, as they are there: the portal
   * makes them members, and a timesheet is not something a customer is on.
   */
  ctx.app.get(
    "/api/projects/people",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const role = sql`coalesce(${schema.member.baseRole}, split_part(${schema.member.role}, ',', 1))`;
      const rows = await db
        .select({ userId: schema.member.userId, name: schema.user.name })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(
          and(
            eq(schema.member.organizationId, orgId),
            sql`${role} not in ('customer', 'customers')`,
          ),
        )
        .orderBy(schema.user.name);
      return c.json({ people: rows });
    },
  );

  ctx.app.get(
    "/api/projects/views",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const projectId = c.req.query("projectId");
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const me = session?.user?.id ?? "";

      const rows = await db
        .select()
        .from(savedView)
        .where(
          and(
            eq(savedView.organizationId, orgId),
            ...(projectId && isUuid(projectId)
              ? [
                  // A view that spans every project belongs on every project's
                  // screen too, which is what the null means.
                  or(
                    eq(savedView.projectId, projectId),
                    isNull(savedView.projectId),
                  ),
                ]
              : []),
            // Everybody's, or mine. Somebody else's private view is not mine
            // to see, and a shared list full of other people's is not a list.
            or(isNull(savedView.ownerId), eq(savedView.ownerId, me)),
          ),
        )
        .orderBy(savedView.position, savedView.name);

      return c.json({ views: rows });
    },
  );

  ctx.app.post(
    "/api/projects/views",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "give the view a name" }, 400);

      /*
       * Arranging your own screen is a read. Putting an arrangement on
       * everybody else's is not.
       *
       * `shared: true` stores the view with no owner, which is what makes it
       * appear for the whole business — and the whole route asked only for
       * `projects: ["read"]`, so anybody who could open a project could add a
       * view to every colleague's screen.
       */
      if (
        asFlag(body.shared, "shared", false) &&
        !(await mayAccess(c.req.raw.headers, { projects: ["update"] }))
      ) {
        return c.json(
          {
            error:
              "a view everybody sees needs projects: update; save it for yourself instead",
          },
          403,
        );
      }

      const display = asText(body.display, "display", "list");
      if (!(DISPLAYS as readonly string[]).includes(display)) {
        return c.json({ error: "unknown way of showing it" }, 400);
      }
      const groupBy = asTextOrNothing(body.groupBy, "groupBy") || null;
      if (groupBy && !(GROUPINGS as readonly string[]).includes(groupBy)) {
        return c.json({ error: "unknown way of grouping it" }, 400);
      }

      let projectId: string | null = null;
      if (body.projectId) {
        const p = await ownedProject(orgId, body.projectId);
        if (!p) return c.json({ error: "unknown project" }, 400);
        projectId = p.id;
      }

      const [row] = await db
        .insert(savedView)
        .values({
          organizationId: orgId,
          projectId,
          name,
          display,
          groupBy,
          /*
           * `filters` is not accepted, deliberately.
           *
           * The column exists and the route used to store whatever was sent —
           * and nothing in this module has ever read it back. A saved view
           * applies its display and its grouping; no filter has ever been
           * applied to anything. Storing a field nobody reads is the shape of a
           * feature without the feature, and it reads as done in every audit.
           *
           * The column stays: migrations here are additive, and dropping one
           * against a shipped schema to tidy up is not worth the risk. What
           * changes is that the API no longer claims to do something it does
           * not do.
           */
          // Private unless it says otherwise: a view somebody made for
          // themselves appearing on everybody's screen is how a shared list
          // stops being usable.
          ownerId: asFlag(body.shared, "shared", false)
            ? null
            : (session?.user?.id ?? null),
        })
        .returning();

      if (row && groupBy === "manual") {
        // A manual board with no columns is a blank screen. These are named
        // to be renamed.
        await db.insert(boardColumn).values(
          ["To do", "Doing", "Done"].map((label, i) => ({
            organizationId: orgId,
            viewId: row.id,
            label,
            position: i,
            taskIds: [],
          })),
        );
      }

      return c.json({ view: row }, 201);
    },
  );

  ctx.app.delete(
    "/api/projects/views/:viewId",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("viewId") ?? "";

      /*
       * **Whose view is it?**
       *
       * This deleted by organization and id, with no owner check and on
       * `projects: ["read"]` — so anybody who could open a project could
       * delete a colleague's private view, or the shared board the team works
       * from, along with the hand-arranged columns underneath it. Nothing warned
       * them and nothing could bring it back.
       *
       * Your own stays a read: a view you made for yourself is yours to drop.
       * Anything else — a shared one, or somebody else's — asks for
       * `projects: ["delete"]`.
       */
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const [existing] = await db
        .select({ ownerId: savedView.ownerId })
        .from(savedView)
        .where(and(eq(savedView.organizationId, orgId), eq(savedView.id, id)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);
      const mine =
        existing.ownerId !== null && existing.ownerId === session?.user?.id;
      if (
        !mine &&
        !(await mayAccess(c.req.raw.headers, { projects: ["delete"] }))
      ) {
        return c.json(
          {
            error:
              existing.ownerId === null
                ? "this view is everybody's; removing it needs projects: delete"
                : "this view belongs to somebody else; removing it needs projects: delete",
          },
          403,
        );
      }

      // Together, so a view is never left without the columns it was
      // arranged with, nor columns left with no view.
      const row = await db.transaction(async (tx) => {
        await tx
          .delete(boardColumn)
          .where(
            and(
              eq(boardColumn.organizationId, orgId),
              eq(boardColumn.viewId, id),
            ),
          );
        const [gone] = await tx
          .delete(savedView)
          .where(and(eq(savedView.organizationId, orgId), eq(savedView.id, id)))
          .returning();
        return gone;
      });
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: true });
    },
  );

  /**
   * A board: its columns, and the cards in each.
   *
   * The columns are derived from whatever the view groups by, so the screen
   * draws one shape whichever kind of board it is. Dropping a card sends a
   * `move` with the field that column stands for, which is the difference
   * between an action board and a list somebody arranged by hand.
   */
  ctx.app.get(
    "/api/projects/:id/board",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const groupBy = c.req.query("groupBy") ?? "status";
      if (!(GROUPINGS as readonly string[]).includes(groupBy)) {
        return c.json({ error: "unknown way of grouping it" }, 400);
      }

      const tasks = await db
        .select()
        .from(task)
        .where(
          and(eq(task.organizationId, orgId), eq(task.projectId, found.id)),
        )
        .orderBy(task.position, task.number);

      // What each column stands for, and which field a drop would set.
      let columns: { id: string | null; label: string; taskIds: string[] }[] =
        [];
      const field =
        groupBy === "status"
          ? "statusId"
          : groupBy === "assignee"
            ? "assigneeId"
            : groupBy === "parent"
              ? "parentId"
              : null;

      if (groupBy === "status") {
        const statuses = await db
          .select()
          .from(taskStatus)
          .where(
            and(
              eq(taskStatus.organizationId, orgId),
              eq(taskStatus.projectId, found.id),
            ),
          )
          .orderBy(taskStatus.position);
        columns = statuses.map((s) => ({
          id: s.id,
          label: s.label,
          taskIds: tasks.filter((t) => t.statusId === s.id).map((t) => t.id),
        }));
      } else if (groupBy === "assignee") {
        const who = [...new Set(tasks.map((t) => t.assigneeId))];
        const names = await namesFor(
          orgId,
          who.filter((x): x is string => Boolean(x)),
        );
        columns = who.map((id) => ({
          id,
          label: id ? (names.get(id) ?? "Somebody who has left") : "Nobody yet",
          taskIds: tasks.filter((t) => t.assigneeId === id).map((t) => t.id),
        }));
      } else if (groupBy === "parent" || groupBy === "milestone") {
        const kind = groupBy === "milestone" ? "milestone" : "phase";
        const parents = tasks.filter((t) => t.type === kind);
        columns = parents.map((p) => ({
          id: p.id,
          label: p.subject,
          // Immediate children only. Grandchildren belong to their own parent,
          // and a column showing both counts the same work twice.
          taskIds: tasks.filter((t) => t.parentId === p.id).map((t) => t.id),
        }));
        columns.push({
          id: null,
          label: "Unassigned",
          taskIds: tasks
            .filter((t) => !t.parentId && t.type === "task")
            .map((t) => t.id),
        });
      } else if (groupBy === "subproject") {
        const children = await db
          .select({ id: project.id, name: project.name })
          .from(project)
          .where(
            and(
              eq(project.organizationId, orgId),
              eq(project.parentId, found.id),
            ),
          );
        const ids = children.map((p) => p.id);
        const theirs = ids.length
          ? await db
              .select()
              .from(task)
              .where(
                and(
                  eq(task.organizationId, orgId),
                  inArray(task.projectId, ids),
                ),
              )
          : [];
        columns = children.map((p) => ({
          id: p.id,
          label: p.name,
          taskIds: theirs.filter((t) => t.projectId === p.id).map((t) => t.id),
        }));
      } else {
        // manual: the columns are rows in a table, and the order is somebody's.
        const view = c.req.query("viewId");
        const cols =
          view && isUuid(view)
            ? await db
                .select()
                .from(boardColumn)
                .where(
                  and(
                    eq(boardColumn.organizationId, orgId),
                    eq(boardColumn.viewId, view),
                  ),
                )
                .orderBy(boardColumn.position)
            : [];
        columns = cols.map((col) => ({
          id: col.id,
          label: col.label,
          taskIds: col.taskIds ?? [],
        }));
      }

      return c.json({
        columns,
        // What a drop should send. Null on a manual board, which changes
        // nothing about the task and only reorders the column.
        field,
        tasks,
      });
    },
  );

  /** Moving a card on a hand-made board, which touches no field on the task. */
  ctx.app.post(
    "/api/projects/columns/:columnId/order",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      const asked = taskIdsFrom(body.taskIds);
      /*
       * Only this business's tasks, in the order asked. Another business's id
       * is dropped exactly as an id nobody has is dropped — the way a card
       * deleted since the screen loaded already was.
       */
      const ours = new Set(
        asked.length === 0
          ? []
          : (
              await db
                .select({ id: task.id })
                .from(task)
                .where(
                  and(eq(task.organizationId, orgId), inArray(task.id, asked)),
                )
            ).map((r) => r.id),
      );
      const taskIds = asked.filter((id) => ours.has(id));

      const [row] = await db
        .update(boardColumn)
        .set({ taskIds })
        .where(
          and(
            eq(boardColumn.organizationId, orgId),
            eq(boardColumn.id, c.req.param("columnId") ?? ""),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ column: row });
    },
  );

  /**
   * The order of the cards inside one column of a field-driven board.
   *
   * The sibling of the route above, and it exists for the same reason. A
   * hand-made board keeps its order in the column's own `taskIds`, so a drop
   * is a rewrite of that list. A field board has no such list: the column is
   * a value — a status, an assignee — and the order inside it is
   * `task.position`, which every read already sorts by and which nothing had
   * ever written. So the cards came out in the order they were created and
   * dragging one within its column did nothing at all, which on a board is
   * the gesture that means "do this one first".
   *
   * The whole column is sent and renumbered from zero, rather than one card
   * being given a new number. Integer positions cannot be slotted between two
   * neighbours, and a scheme that leaves gaps to squeeze into is a scheme that
   * runs out — this is a column on a screen, so the list is short and writing
   * all of it is both simpler and always correct.
   *
   * Ids that are not this organization's are dropped rather than refused: the
   * update is scoped by organization anyway, so a stale id from a board
   * somebody left open moves nothing.
   */
  ctx.app.post(
    "/api/projects/tasks/order",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      const taskIds = taskIdsFrom(body.taskIds);
      if (taskIds.length === 0) return c.json({ moved: 0 });

      let moved = 0;
      for (const [index, id] of taskIds.entries()) {
        const [row] = await db
          .update(task)
          .set({ position: index })
          .where(and(eq(task.organizationId, orgId), eq(task.id, id)))
          .returning({ id: task.id });
        if (row) moved += 1;
      }
      return c.json({ moved });
    },
  );

  /**
   * This week, where the business is: its Monday and the Friday after.
   *
   * Worked out in the browser, in UTC, until 9 October — so from seven on a
   * Sunday evening in Denver the Team screen had already moved to next week,
   * and in Auckland it showed last week until Monday lunchtime. Which day it
   * is belongs to the business's timezone, and the browser does not have it.
   */
  ctx.app.get(
    "/api/projects/week",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const today = dayIn(new Date(), await timezoneFor(orgId));
      // And today itself, for a form whose day starts there: the browser's
      // `toISOString()` is tomorrow in UTC every American evening, so an hour
      // logged at seven at night in Denver was booked to the next day.
      return c.json({
        ...weekOf(today),
        today: today.toISOString().slice(0, 10),
      });
    },
  );

  /**
   * Who is on what, and whether they can be.
   *
   * The team planner and the capacity figure are one question asked twice, so
   * they are one route. Capacity is the working week in the window minus what
   * is already booked — the reference stops at showing the bookings, and the
   * number everybody actually wants is the one that says somebody is over.
   */
  ctx.app.get(
    "/api/projects/planner",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const from = c.req.query("from") ?? "";
      const to = c.req.query("to") ?? "";
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(to)
      ) {
        return c.json({ error: "give a from and a to, as YYYY-MM-DD" }, 400);
      }

      const cal = await calendarFor(orgId);
      const workingDays = workingDaysBetween(from, to, cal);
      /**
       * A working day is seven and a half hours.
       *
       * A guess, and deliberately one number rather than a per-person setting:
       * the question this screen answers is "is somebody obviously
       * over-committed", and that answer does not change between seven and
       * eight. A business that needs it exact needs a rota, not a planner.
       */
      const minutesPerDay = 450;

      // Anything overlapping the window, which is not the same as starting in
      // it: a two-week task that began last Monday is this week's work too.
      const rows = await db
        .select({
          id: task.id,
          subject: task.subject,
          assigneeId: task.assigneeId,
          projectId: task.projectId,
          startsOn: task.startsOn,
          endsOn: task.endsOn,
          estimateMinutes: task.estimateMinutes,
          percentComplete: task.percentComplete,
        })
        .from(task)
        .where(
          and(
            eq(task.organizationId, orgId),
            sql`${task.startsOn} is not null and ${task.endsOn} is not null`,
            lte(task.startsOn, to),
            gte(task.endsOn, from),
          ),
        )
        .orderBy(task.startsOn);

      const logged = await db
        .select({
          userId: timeEntry.userId,
          minutes: sumCents(timeEntry.minutes),
        })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            gte(timeEntry.spentOn, from),
            lte(timeEntry.spentOn, to),
          ),
        )
        .groupBy(timeEntry.userId);
      const loggedBy = new Map(logged.map((r) => [r.userId, r.minutes]));

      const people = [...new Set(rows.map((r) => r.assigneeId))].filter(
        (id): id is string => Boolean(id),
      );
      const names = await namesFor(orgId, people);
      const capacityMinutes = workingDays * minutesPerDay;

      return c.json({
        from,
        to,
        workingDays,
        capacityMinutes,
        people: people.map((id) => {
          const theirs = rows.filter((r) => r.assigneeId === id);
          const booked = theirs.reduce(
            (n, t) => n + (t.estimateMinutes ?? 0),
            0,
          );
          return {
            userId: id,
            // An id that resolves to nothing is somebody who has left the
            // business, and their work is still on the plan — which is exactly
            // what this screen should say rather than showing a bare id.
            name: names.get(id) ?? "Somebody who has left",
            tasks: theirs,
            bookedMinutes: booked,
            loggedMinutes: loggedBy.get(id) ?? 0,
            // The figure the screen colours red.
            overBy: Math.max(0, booked - capacityMinutes),
          };
        }),
        unassigned: rows.filter((r) => !r.assigneeId),
      });
    },
  );

  /** Everything with a date in a window, for the calendar. */
  ctx.app.get(
    "/api/projects/calendar",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const from = c.req.query("from") ?? "";
      const to = c.req.query("to") ?? "";
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(to)
      ) {
        return c.json({ error: "give a from and a to, as YYYY-MM-DD" }, 400);
      }

      const rows = await db
        .select({
          id: task.id,
          subject: task.subject,
          type: task.type,
          projectId: task.projectId,
          projectKey: project.key,
          assigneeId: task.assigneeId,
          startsOn: task.startsOn,
          endsOn: task.endsOn,
          percentComplete: task.percentComplete,
        })
        .from(task)
        .leftJoin(
          project,
          and(
            eq(project.id, task.projectId),
            eq(project.organizationId, task.organizationId),
          ),
        )
        .where(
          and(
            eq(task.organizationId, orgId),
            sql`${task.startsOn} is not null and ${task.endsOn} is not null`,
            lte(task.startsOn, to),
            gte(task.endsOn, from),
          ),
        )
        .orderBy(task.startsOn);

      return c.json({ from, to, tasks: rows });
    },
  );
}

/** The Monday of the week `today` falls in, and the Friday after it. */
export function weekOf(today: Date): { from: string; to: string } {
  const day = 86_400_000;
  const monday = today.getTime() - ((today.getUTCDay() + 6) % 7) * day;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: iso(monday), to: iso(monday + 4 * day) };
}
