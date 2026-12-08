import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, sql } from "@sentrello/db";
import { type ListSpec, searchCondition } from "@sentrello/db/list-query";
import {
  asChoice,
  asFlag,
  asIdOrNothing,
  asTextOrNothing,
  asWholeNumberOrNothing,
  noughtOrMore,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  type Calendar,
  finishFrom,
  nextWorkingDay,
  startAfter,
  workingDaysBetween,
} from "./calendar";
import {
  asDayOrNothing,
  asStoredWhole,
  fits,
  refuseUnwritable,
} from "./helpers";
import { isUuid, ownedMember, ownedProject } from "./projects";
import {
  project,
  task,
  taskActivity,
  taskRelation,
  taskStatus,
  taskWatcher,
} from "./schema";
import { calendarFor } from "./settings";

/** task, milestone or phase. Three, not a configurable set. */
export const TASK_TYPES = ["task", "milestone", "phase"] as const;

/** precedes moves dates; blocks stops a close; relates is a bare link. */
export const RELATION_KINDS = ["precedes", "blocks", "relates"] as const;

/**
 * What a task read carries and neither a create nor an edit writes.
 *
 * Each was answered 200 and dropped: a finish date sent on its own left the
 * plan as it was, and a position sent as an edit left the card where it sat.
 * The message says which field does move it.
 *
 * Known limit: `customValues` has no fields defined against it for tasks yet,
 * so it is refused rather than stored as whatever arrived.
 */
const TASK_UNWRITABLE = {
  number: "is given by the project, in order, when the task is made",
  endsOn:
    "is worked out from startsOn and durationDays and the working week — send those",
  closedAt: "is set by the task's status — send statusId",
  position:
    "is set by dragging the card — POST /api/projects/tasks/:taskId/move",
  customValues: "has no fields defined for tasks yet, so nothing can be kept",
};

/** A task of this business's. */
/**
 * An estimate in minutes, or none: nothing, null, "" and 0 all mean "not
 * estimated", and anything that is not a whole number is refused by name.
 * It was read by truthiness, so `false` cleared an estimate and said so.
 */
function estimateFrom(value: unknown): number | null {
  const minutes = noughtOrMore(
    asWholeNumberOrNothing(value, "estimateMinutes"),
    "estimateMinutes",
  );
  return minutes ? fits(minutes, "estimateMinutes") : null;
}

export async function ownedTask(orgId: string, id: unknown) {
  if (!isUuid(id)) return null;
  const wanted = id as string;
  const [row] = await db
    .select()
    .from(task)
    .where(and(eq(task.id, wanted), eq(task.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}

/**
 * Whether making `parentId` the parent of `taskId` would make a loop.
 *
 * Walked on write, not trusted. A task that is its own ancestor makes the
 * date roll-up below recurse until the request dies, and the person who finds
 * it is whoever opened the plan.
 */
async function wouldLoop(
  orgId: string,
  taskId: string,
  parentId: string,
): Promise<boolean> {
  let cursor: string | null = parentId;
  for (let depth = 0; cursor && depth < 100; depth++) {
    if (cursor === taskId) return true;
    const [row] = await db
      .select({ parentId: task.parentId })
      .from(task)
      .where(and(eq(task.id, cursor), eq(task.organizationId, orgId)))
      .limit(1);
    cursor = row?.parentId ?? null;
  }
  return false;
}

/** Whatever changed, written where a person will read it. */
async function note(
  orgId: string,
  taskId: string,
  userId: string | null,
  changes: { field: string; from: unknown; to: unknown }[],
) {
  if (!changes.length) return;
  await db.insert(taskActivity).values({
    organizationId: orgId,
    taskId,
    userId,
    kind: "change",
    changes,
  });
}

type TaskRow = NonNullable<Awaited<ReturnType<typeof ownedTask>>>;

/**
 * A task moving to another column, checked and turned into fields.
 *
 * Shared by the edit and the board's drag, because the drag is how most tasks
 * get closed: with the blocker check only on the edit, a card dragged into
 * Done went through whatever was still blocking it.
 */
async function statusChange(
  orgId: string,
  existing: TaskRow,
  statusId: unknown,
): Promise<
  { error: string; code: 400 | 409 } | { fields: Record<string, unknown> }
> {
  const wanted = asIdOrNothing(statusId, "statusId");
  if (!wanted) return { error: "unknown status", code: 400 };
  const [s] = await db
    .select()
    .from(taskStatus)
    .where(
      and(
        eq(taskStatus.id, wanted),
        eq(taskStatus.organizationId, orgId),
        eq(taskStatus.projectId, existing.projectId),
      ),
    )
    .limit(1);
  if (!s) return { error: "unknown status", code: 400 };

  /**
   * A blocked task cannot be closed.
   *
   * The only relation other than `precedes` that stops anything, and the
   * reason `blocks` is worth having at all: without this it is a label.
   */
  if (s.isClosed && !existing.closedAt) {
    const blockers = await db
      .select({ id: taskRelation.fromTaskId })
      .from(taskRelation)
      .where(
        and(
          eq(taskRelation.organizationId, orgId),
          eq(taskRelation.kind, "blocks"),
          eq(taskRelation.toTaskId, existing.id),
        ),
      );
    if (blockers.length) {
      const open = await db
        .select({ id: task.id })
        .from(task)
        .where(
          and(
            eq(task.organizationId, orgId),
            inArray(
              task.id,
              blockers.map((b) => b.id),
            ),
            sql`${task.closedAt} is null`,
          ),
        );
      if (open.length) {
        return {
          error: `still blocked by ${open.length} task${open.length > 1 ? "s" : ""} that ${open.length > 1 ? "are" : "is"} not finished`,
          code: 409,
        };
      }
    }
  }

  return {
    fields: {
      statusId: s.id,
      closedAt: s.isClosed ? (existing.closedAt ?? new Date()) : null,
      ...(s.isClosed ? { percentComplete: 100 } : {}),
    },
  };
}

/** A new parent for a task, checked: same project, and never a loop. */
async function parentChange(
  orgId: string,
  existing: TaskRow,
  parentId: unknown,
): Promise<{ error: string } | { parentId: string | null }> {
  if (!parentId) return { parentId: null };
  const parent = await ownedTask(orgId, parentId);
  if (!parent || parent.projectId !== existing.projectId) {
    return { error: "unknown parent task" };
  }
  if (parent.id === existing.id) {
    return { error: "a task cannot be its own parent" };
  }
  if (await wouldLoop(orgId, existing.id, parent.id)) {
    return { error: "that would make the task its own ancestor" };
  }
  return { parentId: parent.id };
}

/**
 * Push everything that follows `taskId` to a date that respects it.
 *
 * Only `precedes` moves anything, and only successors in `automatic` mode: a
 * task somebody dated by hand keeps its dates, and rightly so. Somebody who set
 * a date meant it.
 *
 * Bounded rather than recursive-until-done. A chain long enough to hit the
 * limit is a plan nobody is reading, and a request that walks it for ever is
 * worse than one that stops.
 */
export async function reschedule(
  orgId: string,
  fromTaskId: string,
  cal: Calendar,
  depth = 0,
): Promise<void> {
  if (depth > 50) return;

  const successors = await db
    .select({ toTaskId: taskRelation.toTaskId, lagDays: taskRelation.lagDays })
    .from(taskRelation)
    .where(
      and(
        eq(taskRelation.organizationId, orgId),
        eq(taskRelation.kind, "precedes"),
        eq(taskRelation.fromTaskId, fromTaskId),
      ),
    );
  if (!successors.length) return;

  const [predecessor] = await db
    .select({ endsOn: task.endsOn })
    .from(task)
    .where(and(eq(task.id, fromTaskId), eq(task.organizationId, orgId)))
    .limit(1);
  if (!predecessor?.endsOn) return;

  for (const s of successors) {
    const next = await ownedTask(orgId, s.toTaskId);
    if (!next || next.scheduling !== "automatic") continue;

    const startsOn = startAfter(predecessor.endsOn, s.lagDays, cal);
    // A milestone is a date, not a span: it has no duration to add.
    const duration =
      next.type === "milestone" ? 1 : Math.max(1, next.durationDays ?? 1);
    const endsOn =
      next.type === "milestone"
        ? startsOn
        : finishFrom(startsOn, duration, cal);

    if (next.startsOn === startsOn && next.endsOn === endsOn) continue;

    await db
      .update(task)
      .set({ startsOn, endsOn, updatedAt: new Date() })
      .where(and(eq(task.id, next.id), eq(task.organizationId, orgId)));
    await note(orgId, next.id, null, [
      { field: "startsOn", from: next.startsOn, to: startsOn },
      { field: "endsOn", from: next.endsOn, to: endsOn },
    ]);

    await reschedule(orgId, next.id, cal, depth + 1);
    await rollUp(orgId, next.parentId, cal);
  }
}

/**
 * A parent's dates and progress, from its children.
 *
 * Earliest start, latest finish, and progress weighted by estimate rather than
 * counted: a parent with a two-hour task done and a two-week one untouched is
 * not half finished, and saying so is how a plan lies to the person reading it.
 */
export async function rollUp(
  orgId: string,
  parentId: string | null,
  cal: Calendar,
  depth = 0,
): Promise<void> {
  if (!parentId || depth > 50) return;

  const children = await db
    .select({
      startsOn: task.startsOn,
      endsOn: task.endsOn,
      percentComplete: task.percentComplete,
      estimateMinutes: task.estimateMinutes,
    })
    .from(task)
    .where(and(eq(task.organizationId, orgId), eq(task.parentId, parentId)));
  if (!children.length) return;

  const starts = children.map((c) => c.startsOn).filter(Boolean) as string[];
  const ends = children.map((c) => c.endsOn).filter(Boolean) as string[];

  // Weighted by effort, with an unestimated task counting as one unit so a
  // plan nobody has estimated still produces a believable number.
  const weight = (c: (typeof children)[number]) =>
    Math.max(1, c.estimateMinutes ?? 60);
  const total = children.reduce((n, c) => n + weight(c), 0);
  const done = children.reduce(
    (n, c) => n + weight(c) * (c.percentComplete ?? 0),
    0,
  );

  const parent = await ownedTask(orgId, parentId);
  if (!parent) return;

  const startsOn = starts.length ? starts.slice().sort()[0] : parent.startsOn;
  const endsOn = ends.length ? ends.slice().sort().at(-1) : parent.endsOn;
  const percentComplete = total ? Math.round(done / total) : 0;

  await db
    .update(task)
    .set({
      startsOn: startsOn ?? null,
      endsOn: endsOn ?? null,
      durationDays:
        startsOn && endsOn ? workingDaysBetween(startsOn, endsOn, cal) : null,
      percentComplete,
      updatedAt: new Date(),
    })
    .where(and(eq(task.id, parentId), eq(task.organizationId, orgId)));

  await rollUp(orgId, parent.parentId, cal, depth + 1);
}

export function registerTasks(ctx: ModuleContext) {
  ctx.app.get(
    "/api/projects/:id/tasks",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const assignee = c.req.query("assignee");
      const statusId = c.req.query("statusId");
      const rows = await db
        .select()
        .from(task)
        .where(
          and(
            eq(task.organizationId, orgId),
            eq(task.projectId, found.id),
            ...(assignee ? [eq(task.assigneeId, assignee)] : []),
            ...(statusId && isUuid(statusId)
              ? [eq(task.statusId, statusId)]
              : []),
            ...(c.req.query("open") === "yes"
              ? [sql`${task.closedAt} is null`]
              : []),
          ),
        )
        .orderBy(task.position, task.number);

      return c.json({ tasks: rows });
    },
  );

  ctx.app.post(
    "/api/projects/:id/tasks",
    requireSession(),
    requirePermission({ projects: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, {
        ...TASK_UNWRITABLE,
        scheduling:
          "starts manual, because a new task has nothing to be scheduled from — change it once it has a predecessor or a child",
      });
      const subject = asText(body.subject, "subject").trim();
      if (!subject) return c.json({ error: "give the task a subject" }, 400);

      const type = asText(body.type, "type", "task");
      if (!(TASK_TYPES as readonly string[]).includes(type)) {
        return c.json({ error: "unknown task type" }, 400);
      }

      let parentId: string | null = null;
      if (body.parentId) {
        const parent = await ownedTask(orgId, body.parentId);
        if (!parent || parent.projectId !== found.id) {
          return c.json({ error: "unknown parent task" }, 400);
        }
        parentId = parent.id;
      }

      let statusId: string | null = null;
      const askedStatus = asIdOrNothing(body.statusId, "statusId");
      if (askedStatus) {
        const [s] = await db
          .select({ id: taskStatus.id })
          .from(taskStatus)
          .where(
            and(
              eq(taskStatus.id, askedStatus),
              eq(taskStatus.organizationId, orgId),
              eq(taskStatus.projectId, found.id),
            ),
          )
          .limit(1);
        if (!s) return c.json({ error: "unknown status" }, 400);
        statusId = s.id;
      } else {
        const [first] = await db
          .select({ id: taskStatus.id })
          .from(taskStatus)
          .where(
            and(
              eq(taskStatus.organizationId, orgId),
              eq(taskStatus.projectId, found.id),
            ),
          )
          .orderBy(taskStatus.position)
          .limit(1);
        statusId = first?.id ?? null;
      }

      /**
       * Assigned to somebody who works here, or to nobody.
       *
       * Checked rather than stored as typed: an id that is not a member of
       * this business is a task nobody in it can see in their own list, and —
       * until the board stopped resolving strangers — a colleague's name from
       * another business printed on a column heading.
       */
      let assigneeId: string | null = null;
      if (body.assigneeId) {
        assigneeId = await ownedMember(orgId, body.assigneeId, "assigneeId");
        if (!assigneeId) {
          return c.json({ error: "nobody here has that id" }, 400);
        }
      }

      const cal = await calendarFor(orgId);
      const asked = asDayOrNothing(body.startsOn, "startsOn");
      const startsOn = asked ? nextWorkingDay(asked, cal) : null;
      const durationDays =
        type === "milestone"
          ? null
          : noughtOrMore(
              asStoredWhole(body.durationDays, "durationDays", 1),
              "durationDays",
            ) || 1;
      const endsOn = startsOn
        ? type === "milestone"
          ? startsOn
          : finishFrom(startsOn, durationDays ?? 1, cal)
        : null;

      /**
       * The next number in this project, taken as one statement.
       *
       * `max + 1` read and then written separately is a race two people
       * creating tasks at once will lose, and the unique index would turn that
       * into an error on a perfectly reasonable action.
       */
      const [row] = await db
        .insert(task)
        .values({
          organizationId: orgId,
          projectId: found.id,
          number: sql<number>`(
            select coalesce(max(${task.number}), 0) + 1
            from ${task}
            where ${task.organizationId} = ${orgId}
              and ${task.projectId} = ${found.id}
          )` as unknown as number,
          subject,
          description: asTextOrNothing(body.description, "description"),
          type,
          statusId,
          priority: noughtOrMore(
            asStoredWhole(body.priority, "priority", 2),
            "priority",
          ),
          assigneeId,
          parentId,
          startsOn,
          endsOn,
          durationDays,
          scheduling: "manual",
          estimateMinutes: estimateFrom(body.estimateMinutes),
          billable: asFlag(body.billable, "billable", true),
          // Read as the edit reads it, which it always did; the create
          // answered 201 and started every task at nought whatever was sent.
          percentComplete: Math.max(
            0,
            Math.min(
              100,
              asStoredWhole(body.percentComplete, "percentComplete", 0),
            ),
          ),
        })
        .returning();

      if (row && parentId) await rollUp(orgId, parentId, cal);
      return c.json({ task: row, key: `${found.key}-${row?.number}` }, 201);
    },
  );

  ctx.app.patch(
    "/api/projects/tasks/:taskId",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const existing = await ownedTask(orgId, c.req.param("taskId"));
      if (!existing) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, {
        ...TASK_UNWRITABLE,
        projectId:
          "stays the project the task was made in, whose key its number reads under",
        type: "is chosen when the task is made — add a new milestone or phase instead",
      });
      const cal = await calendarFor(orgId);
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      const changes: { field: string; from: unknown; to: unknown }[] = [];

      if (body.subject !== undefined) {
        const subject = asText(body.subject, "subject").trim();
        if (!subject) return c.json({ error: "give the task a subject" }, 400);
        if (subject !== existing.subject) {
          changes.push({
            field: "subject",
            from: existing.subject,
            to: subject,
          });
        }
        patch.subject = subject;
      }
      if (body.description !== undefined)
        patch.description = asTextOrNothing(body.description, "description");
      if (body.priority !== undefined)
        patch.priority = noughtOrMore(
          asStoredWhole(body.priority, "priority"),
          "priority",
        );
      if (body.estimateMinutes !== undefined) {
        patch.estimateMinutes = estimateFrom(body.estimateMinutes);
      }
      if (body.billable !== undefined)
        patch.billable = asFlag(body.billable, "billable", false);
      if (body.assigneeId !== undefined) {
        if (body.assigneeId) {
          const who = await ownedMember(orgId, body.assigneeId, "assigneeId");
          /*
           * Or whoever the task already names.
           *
           * Somebody leaves, their membership goes, and the tasks they were on
           * still name them — which is the point: the plan says who was doing
           * what. But the screen sends every field it drew, so saving a date on
           * one of those tasks came back "nobody here has that id" and the only
           * way to touch it was to reassign it first.
           */
          if (!who && body.assigneeId !== existing.assigneeId) {
            return c.json({ error: "nobody here has that id" }, 400);
          }
          patch.assigneeId = who ?? existing.assigneeId;
        } else {
          patch.assigneeId = null;
        }
        if (patch.assigneeId !== existing.assigneeId) {
          changes.push({
            field: "assigneeId",
            from: existing.assigneeId,
            to: patch.assigneeId,
          });
        }
      }
      if (body.percentComplete !== undefined) {
        /*
         * A leaf's to set. A parent's is the weighted sum of its children,
         * recomputed whenever one of them changes, so a figure typed onto a
         * phase stood until the next child moved and then vanished.
         */
        const [child] = await db
          .select({ id: task.id })
          .from(task)
          .where(
            and(eq(task.organizationId, orgId), eq(task.parentId, existing.id)),
          )
          .limit(1);
        if (child) {
          return c.json(
            {
              error:
                "percentComplete is worked out from the tasks under this one — set it on those",
            },
            400,
          );
        }
        const pct = Math.max(
          0,
          Math.min(100, asStoredWhole(body.percentComplete, "percentComplete")),
        );
        patch.percentComplete = pct;
      }

      if (body.statusId !== undefined) {
        const moved = await statusChange(orgId, existing, body.statusId);
        if ("error" in moved) return c.json({ error: moved.error }, moved.code);
        Object.assign(patch, moved.fields);
        changes.push({
          field: "statusId",
          from: existing.statusId,
          to: moved.fields.statusId,
        });
      }

      if (body.parentId !== undefined) {
        const placed = await parentChange(orgId, existing, body.parentId);
        if ("error" in placed) return c.json({ error: placed.error }, 400);
        patch.parentId = placed.parentId;
      }

      if (body.scheduling !== undefined) {
        const mode = asChoice(body.scheduling, "scheduling", [
          "manual",
          "automatic",
        ]);
        if (mode === "automatic") {
          /**
           * Automatic only where there is something to derive from.
           *
           * A task with neither a predecessor nor a child has nothing to
           * compute its dates from, so "automatic" would mean "keeps whatever
           * it has" — a mode that lies about what it does.
           */
          const [pred] = await db
            .select({ id: taskRelation.id })
            .from(taskRelation)
            .where(
              and(
                eq(taskRelation.organizationId, orgId),
                eq(taskRelation.kind, "precedes"),
                eq(taskRelation.toTaskId, existing.id),
              ),
            )
            .limit(1);
          const [child] = await db
            .select({ id: task.id })
            .from(task)
            .where(
              and(
                eq(task.organizationId, orgId),
                eq(task.parentId, existing.id),
              ),
            )
            .limit(1);
          if (!pred && !child) {
            return c.json(
              {
                error:
                  "give it a predecessor or a child first — there is nothing to schedule it from",
              },
              400,
            );
          }
        }
        patch.scheduling = mode;
      }

      const datesTouched =
        body.startsOn !== undefined || body.durationDays !== undefined;
      if (datesTouched) {
        const asked = asDayOrNothing(body.startsOn, "startsOn");
        const startsOn =
          body.startsOn === undefined
            ? existing.startsOn
            : asked
              ? nextWorkingDay(asked, cal)
              : null;
        const duration =
          existing.type === "milestone"
            ? null
            : noughtOrMore(
                asStoredWhole(
                  body.durationDays,
                  "durationDays",
                  existing.durationDays ?? 1,
                ),
                "durationDays",
              ) || 1;
        patch.startsOn = startsOn;
        patch.durationDays = duration;
        patch.endsOn = startsOn
          ? existing.type === "milestone"
            ? startsOn
            : finishFrom(startsOn, duration ?? 1, cal)
          : null;
        if (startsOn !== existing.startsOn) {
          changes.push({
            field: "startsOn",
            from: existing.startsOn,
            to: startsOn,
          });
        }
      }

      const [row] = await db
        .update(task)
        .set(patch)
        .where(and(eq(task.id, existing.id), eq(task.organizationId, orgId)))
        .returning();

      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      await note(orgId, existing.id, session?.user?.id ?? null, changes);

      // Everything downstream of a date change, then the parents above it.
      if (datesTouched) await reschedule(orgId, existing.id, cal);
      await rollUp(orgId, row?.parentId ?? existing.parentId, cal);

      return c.json({ task: row });
    },
  );

  /**
   * Dragging a card: a column and a position in one call.
   *
   * One request because it is one gesture. Two would let a card land in the
   * right column at the wrong height, and the screen would have to decide
   * which half to believe when the second failed.
   */
  ctx.app.post(
    "/api/projects/tasks/:taskId/move",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const existing = await ownedTask(orgId, c.req.param("taskId"));
      if (!existing) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      const patch: Record<string, unknown> = { updatedAt: new Date() };

      if (body.statusId) {
        const moved = await statusChange(orgId, existing, body.statusId);
        if ("error" in moved) return c.json({ error: moved.error }, moved.code);
        Object.assign(patch, moved.fields);
      }
      // The phase board: dropping a card under another phase re-parents it.
      if (body.parentId !== undefined) {
        const placed = await parentChange(orgId, existing, body.parentId);
        if ("error" in placed) return c.json({ error: placed.error }, 400);
        patch.parentId = placed.parentId;
      }
      if (body.assigneeId !== undefined) {
        if (body.assigneeId) {
          const who = await ownedMember(orgId, body.assigneeId, "assigneeId");
          // As in the PATCH above: whoever the task already names is allowed
          // back, so a card assigned to somebody who has left can still be
          // dragged between columns. A new id must still be one of ours.
          if (!who && body.assigneeId !== existing.assigneeId) {
            return c.json({ error: "nobody here has that id" }, 400);
          }
          patch.assigneeId = who ?? existing.assigneeId;
        } else {
          patch.assigneeId = null;
        }
      }
      if (body.position !== undefined)
        patch.position = noughtOrMore(
          asStoredWhole(body.position, "position"),
          "position",
        );

      const [row] = await db
        .update(task)
        .set(patch)
        .where(and(eq(task.id, existing.id), eq(task.organizationId, orgId)))
        .returning();

      // A close or a new parent changes what the phases above it add up to,
      // the one it left as well as the one it joined.
      if (patch.closedAt !== undefined || patch.parentId !== undefined) {
        const cal = await calendarFor(orgId);
        await rollUp(orgId, row?.parentId ?? null, cal);
        if (existing.parentId !== row?.parentId) {
          await rollUp(orgId, existing.parentId, cal);
        }
      }
      return c.json({ task: row });
    },
  );

  /** What was said and what changed, newest last, as one stream. */
  ctx.app.get(
    "/api/projects/tasks/:taskId/activity",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedTask(orgId, c.req.param("taskId"));
      if (!found) return c.json({ error: "not found" }, 404);
      const rows = await db
        .select()
        .from(taskActivity)
        .where(
          and(
            eq(taskActivity.organizationId, orgId),
            eq(taskActivity.taskId, found.id),
          ),
        )
        .orderBy(taskActivity.createdAt);

      // Who is watching, from the same fetch the panel already makes.
      //
      // Without it the button on that panel had no way to know whether you
      // were already watching, so it said "Watch this" to somebody who was and
      // there was no way back off the list at all — the route that takes you
      // off it existed and nothing called it.
      const watchers = await db
        .select({ userId: taskWatcher.userId })
        .from(taskWatcher)
        .where(
          and(
            eq(taskWatcher.organizationId, orgId),
            eq(taskWatcher.taskId, found.id),
          ),
        );

      // `me` so the panel can tell "somebody is watching this" from "I am".
      // The route that takes you off the list is addressed by user id, and the
      // screen has no other way to know its own.
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;

      return c.json({
        activity: rows,
        watchers: watchers.map((w) => w.userId),
        me: session?.user?.id ?? null,
      });
    },
  );

  ctx.app.post(
    "/api/projects/tasks/:taskId/comments",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedTask(orgId, c.req.param("taskId"));
      if (!found) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json()) as Record<string, unknown>;
      const text = asText(body.body, "body").trim();
      if (!text) return c.json({ error: "write something first" }, 400);

      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const [row] = await db
        .insert(taskActivity)
        .values({
          organizationId: orgId,
          taskId: found.id,
          userId: session?.user?.id ?? null,
          kind: "comment",
          body: text,
        })
        .returning();
      return c.json({ comment: row }, 201);
    },
  );

  /**
   * Finding a task anywhere in the business.
   *
   * A dependency may cross projects — the kitchen waits on the extension being
   * watertight — and the screen has to be able to name the other end. Searching
   * within one project would make the feature invisible even though the server
   * has always allowed it.
   *
   * Returns the project's key with every hit, because `KITCHEN-14 Fit units`
   * is a task somebody recognises and `Fit units` on its own is three tasks in
   * three jobs.
   */
  const TASK_SEARCH: ListSpec = {
    search: [task.subject, project.key],
    sortable: { number: task.number },
    defaultSort: { field: "number", order: "asc" },
  };

  ctx.app.get(
    "/api/projects/tasks/search",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const q = (c.req.query("q") ?? "").trim();
      const exclude = c.req.query("exclude");

      const rows = await db
        .select({
          id: task.id,
          number: task.number,
          subject: task.subject,
          type: task.type,
          startsOn: task.startsOn,
          endsOn: task.endsOn,
          projectId: task.projectId,
          projectKey: project.key,
          projectName: project.name,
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
            // Escaped by the platform: "50%" is a subject, not a wildcard.
            searchCondition(TASK_SEARCH, q),
            // Never offer the task its own relation would point at.
            ...(exclude && isUuid(exclude)
              ? [sql`${task.id} <> ${exclude}`]
              : []),
          ),
        )
        .orderBy(project.key, task.number)
        .limit(25);

      return c.json({ tasks: rows });
    },
  );

  /** Relations, and the reschedule that follows one being made. */
  ctx.app.get(
    "/api/projects/tasks/:taskId/relations",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedTask(orgId, c.req.param("taskId"));
      if (!found) return c.json({ error: "not found" }, 404);
      const rows = await db
        .select()
        .from(taskRelation)
        .where(
          and(
            eq(taskRelation.organizationId, orgId),
            sql`(${taskRelation.fromTaskId} = ${found.id} or ${taskRelation.toTaskId} = ${found.id})`,
          ),
        );

      /**
       * What is at the other end, and which job it belongs to.
       *
       * A list of uuids is not a list of dependencies. The project key matters
       * most when it is a different one — "waiting on EXT-4" is the whole point
       * of the feature, and without it the screen cannot say so.
       */
      const otherIds = rows.map((r) =>
        r.fromTaskId === found.id ? r.toTaskId : r.fromTaskId,
      );
      const others = otherIds.length
        ? await db
            .select({
              id: task.id,
              number: task.number,
              subject: task.subject,
              startsOn: task.startsOn,
              endsOn: task.endsOn,
              projectId: task.projectId,
              projectKey: project.key,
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
              and(eq(task.organizationId, orgId), inArray(task.id, otherIds)),
            )
        : [];
      const byId = new Map(others.map((o) => [o.id, o]));

      return c.json({
        relations: rows.map((r) => {
          const otherId = r.fromTaskId === found.id ? r.toTaskId : r.fromTaskId;
          const other = byId.get(otherId);
          return {
            ...r,
            // Which way round it reads from this task's point of view.
            direction: r.fromTaskId === found.id ? "outgoing" : "incoming",
            other: other ?? null,
            crossProject: Boolean(other && other.projectId !== found.projectId),
          };
        }),
      });
    },
  );

  ctx.app.post(
    "/api/projects/tasks/:taskId/relations",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const from = await ownedTask(orgId, c.req.param("taskId"));
      if (!from) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      const kind = asText(body.kind, "kind", "relates");
      if (!(RELATION_KINDS as readonly string[]).includes(kind)) {
        return c.json({ error: "unknown kind of relation" }, 400);
      }
      const to = await ownedTask(orgId, body.toTaskId);
      if (!to) return c.json({ error: "unknown task" }, 400);
      if (to.id === from.id) {
        return c.json({ error: "a task cannot relate to itself" }, 400);
      }

      /**
       * A chain of predecessors that comes back to where it started would make
       * `reschedule` chase its own tail, so the loop is refused at the point
       * somebody tries to create it rather than survived afterwards.
       */
      if (kind === "precedes" && (await precedesLoops(orgId, from.id, to.id))) {
        return c.json(
          { error: "that would make a loop: it already comes before this one" },
          400,
        );
      }

      const [row] = await db
        .insert(taskRelation)
        .values({
          organizationId: orgId,
          kind,
          fromTaskId: from.id,
          toTaskId: to.id,
          lagDays: asStoredWhole(body.lagDays, "lagDays", 0) || 0,
        })
        .onConflictDoNothing()
        .returning();

      if (kind === "precedes") {
        const cal = await calendarFor(orgId);
        await reschedule(orgId, from.id, cal);
      }
      return c.json({ relation: row ?? null }, 201);
    },
  );

  ctx.app.delete(
    "/api/projects/relations/:relationId",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .delete(taskRelation)
        .where(
          and(
            eq(taskRelation.id, c.req.param("relationId") ?? ""),
            eq(taskRelation.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: true });
    },
  );

  /** Watchers: told about a task without being the one doing it. */
  ctx.app.post(
    "/api/projects/tasks/:taskId/watchers",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedTask(orgId, c.req.param("taskId"));
      if (!found) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      const asked = asText(body.userId, "userId", session?.user?.id ?? "");
      if (!asked) return c.json({ error: "who is watching?" }, 400);
      /**
       * The one of these ids that is about to be used to send something.
       *
       * A watcher list is the path to notifications, and an unverified id on
       * it is an email to somebody at another business about work they cannot
       * see. Checked now, before there is anything to send, rather than after.
       */
      const userId = await ownedMember(orgId, asked);
      if (!userId) return c.json({ error: "nobody here has that id" }, 400);

      await db
        .insert(taskWatcher)
        .values({ organizationId: orgId, taskId: found.id, userId })
        .onConflictDoNothing();
      return c.json({ watching: true }, 201);
    },
  );

  ctx.app.delete(
    "/api/projects/tasks/:taskId/watchers/:userId",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const who = c.req.param("userId") ?? "";
      /*
       * Stopping your own notifications is a read. Stopping somebody else's is
       * not.
       *
       * This took the id from the path and deleted on `projects: ["read"]`, so
       * anybody who could open a task could quietly take a colleague off it —
       * and the first that colleague knows is that they stopped hearing about
       * their own work. Adding one is left at read: it is bounded to members of
       * this business by `ownedMember` above, and putting somebody on a thread
       * is how a team works.
       */
      const session = c.get("session") as
        | { user?: { id?: string } }
        | undefined;
      if (
        who !== session?.user?.id &&
        !(await mayAccess(c.req.raw.headers, { projects: ["update"] }))
      ) {
        return c.json(
          {
            error:
              "taking somebody else off a task needs projects: update; you can stop watching it yourself",
          },
          403,
        );
      }
      await db
        .delete(taskWatcher)
        .where(
          and(
            eq(taskWatcher.organizationId, orgId),
            eq(taskWatcher.taskId, c.req.param("taskId") ?? ""),
            eq(taskWatcher.userId, who),
          ),
        );
      return c.json({ watching: false });
    },
  );
}

/** Whether `to` already reaches `from` through `precedes`, in any number of hops. */
async function precedesLoops(
  orgId: string,
  fromId: string,
  toId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let frontier = [toId];
  for (let depth = 0; frontier.length && depth < 50; depth++) {
    const rows = await db
      .select({ toTaskId: taskRelation.toTaskId })
      .from(taskRelation)
      .where(
        and(
          eq(taskRelation.organizationId, orgId),
          eq(taskRelation.kind, "precedes"),
          inArray(taskRelation.fromTaskId, frontier),
        ),
      );
    const next: string[] = [];
    for (const r of rows) {
      if (r.toTaskId === fromId) return true;
      if (!seen.has(r.toTaskId)) {
        seen.add(r.toTaskId);
        next.push(r.toTaskId);
      }
    }
    frontier = next;
  }
  return false;
}
