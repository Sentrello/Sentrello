import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNull, or, schema, sql } from "@sentrello/db";
import { companyNames, contactNames } from "@sentrello/db/crm";
import {
  type ListSpec,
  allConditions,
  countExpression,
  orderByWith as listOrderWith,
  listParams,
  pageWindow,
  searchCondition,
} from "@sentrello/db/list-query";
import { centsFromDriver, sumCents } from "@sentrello/db/money";
import {
  asFlag,
  asIdOrNothing,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, Next, RouteContext } from "@sentrello/module-sdk";
import { shiftWorkingDays } from "./calendar";
import { type ProOnly, asDayOrNothing, refuseUnwritable } from "./helpers";
import { jobMoneyMany, unbilledHour } from "./money";
import {
  boardColumn,
  budget,
  budgetLine,
  costEntry,
  project,
  projectShare,
  savedView,
  task,
  taskActivity,
  taskRelation,
  taskStatus,
  taskWatcher,
  timeEntry,
} from "./schema";
import { DEFAULT_STATUSES, calendarFor } from "./settings";

/**
 * What a project read carries and an edit does not write.
 *
 * Refused on a create and an edit alike. The two names are looked up from the
 * CRM on every read, so the screen can print a customer without fetching the
 * whole contact list; the job points at the record, and the record keeps its
 * own name. A name sent here was answered 200 and the project still belonged
 * to whoever it did before.
 *
 * Known limit: `customValues` is a column with no fields defined against it
 * for projects yet, so there is nothing a value could be checked against.
 * Refused until projects gain fields of their own, rather than stored as
 * whatever arrived.
 */
const PROJECT_UNWRITABLE = {
  companyName:
    "comes from the linked company — send companyId to change who the job is for",
  contactName:
    "comes from the linked contact — send contactId to change who the job is for",
  customValues:
    "has no fields defined for projects yet, so nothing can be kept",
};

/** A uuid, or nothing. Keeps a malformed id out of every query below. */
export function isUuid(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

/**
 * The four words a project's status may be.
 *
 * Not a percentage. A percentage invites an argument about whether the job is
 * 60 or 65 per cent done; these are the answer somebody actually gives when
 * asked how it is going.
 */
export const PROJECT_STATUSES = [
  "on_track",
  "at_risk",
  "off_track",
  "finished",
] as const;

/**
 * A key that can be said out loud and typed without escaping.
 *
 * It prefixes every task — `KITCHEN-14` — so it lives on printed job sheets
 * and in text messages. Upper case because that is how everybody writes them
 * anyway, and refusing lower case is kinder than silently changing it.
 */
export function readKey(value: unknown): string | { error: string } {
  const key = (asTextOrNothing(value, "key") ?? "").trim().toUpperCase();
  if (!key) return { error: "give the project a short key, like KITCHEN" };
  if (key.length > 12)
    return { error: "a key of more than 12 characters stops being short" };
  if (!/^[A-Z][A-Z0-9-]*$/.test(key)) {
    return { error: "letters and numbers, starting with a letter" };
  }
  return key;
}

/**
 * Whether a write failed because the key is already taken.
 *
 * On the Postgres code rather than the message: `23505` is unique-violation
 * whatever the constraint is called, and a rename of the index must not turn a
 * clear 409 back into a 500.
 *
 * Two things this got wrong before the test caught them. `.catch()` on the
 * query builder does not intercept, so it needs a real `try`; and the code is
 * not on the error thrown but on its `cause`, because Drizzle wraps what the
 * driver raises. Either mistake turns a name collision anybody can cause into
 * a 500.
 */
function isDuplicateKey(err: unknown): boolean {
  // Drizzle wraps driver errors, so the Postgres code is on the cause rather
  // than on what is thrown. Both are checked: the wrapper is an implementation
  // detail of the ORM and has changed before.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

/** A contact this business owns, or null. Never another tenant's. */
async function ownedContact(
  orgId: string,
  id: unknown,
): Promise<string | null> {
  const wanted = asIdOrNothing(id, "contactId");
  if (!wanted) return null;
  const [row] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, wanted),
        eq(schema.contacts.organizationId, orgId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** A company this business owns, or null. */
async function ownedCompany(
  orgId: string,
  id: unknown,
): Promise<string | null> {
  const wanted = asIdOrNothing(id, "companyId");
  if (!wanted) return null;
  const [row] = await db
    .select({ id: schema.companies.id })
    .from(schema.companies)
    .where(
      and(
        eq(schema.companies.id, wanted),
        eq(schema.companies.organizationId, orgId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * The accounting class a project's money belongs to.
 *
 * Checked against this business's own dimensions, because a class id from
 * another tenant on our project would put our costs in their profit and loss —
 * the same failure the accounting module's own tests are written against.
 */
async function ownedClass(orgId: string, id: unknown): Promise<string | null> {
  const wanted = asIdOrNothing(id, "classId");
  if (!wanted) return null;
  const [row] = await db
    .select({ id: schema.dimensions.id })
    .from(schema.dimensions)
    .where(
      and(
        eq(schema.dimensions.id, wanted),
        eq(schema.dimensions.organizationId, orgId),
        eq(schema.dimensions.kind, "class"),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * A platform user who works at this business, or null.
 *
 * Every id this module keeps against a person — who a task is assigned to,
 * whose row on the rate card, who is watching, whose hours these are, whose
 * time a budget line plans — is a platform user id, and until now not one of
 * them was checked on the way in. Inert only by luck, and not even that:
 * `namesFor` in `views.ts` resolved whatever id it was handed straight out of
 * the user table, so a board columned by assignee printed a stranger's name to
 * anybody who had written one in.
 *
 * Refused rather than defaulted. A missing letterhead has a correct answer and
 * an assignee does not: nobody means "give it to the person we do not employ",
 * so there is nothing to fall back to and quietly dropping it would be a lie
 * told to whoever thought they had assigned the work.
 *
 * It is a membership read and not a list of this module's own: the Users
 * module owns who works here, and somebody taken off it stops being assignable
 * with no second screen to remember. The same question belongs in Core as a
 * helper every module can call — see the note at the foot of this file.
 */
export async function ownedMember(
  orgId: string,
  id: unknown,
  field = "userId",
): Promise<string | null> {
  // Text or a 400 naming it: `{}` was read as nobody.
  const userId = asTextOrNothing(id, field)?.trim() ?? "";
  if (!userId) return null;
  const [row] = await db
    .select({ id: schema.member.userId })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.userId, userId),
        eq(schema.member.organizationId, orgId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** A project of this business's, by id. */
export async function ownedProject(orgId: string, id: unknown) {
  if (!isUuid(id)) return null;
  const wanted = id as string;
  const [row] = await db
    .select()
    .from(project)
    .where(and(eq(project.id, wanted), eq(project.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}

/**
 * Whether making `parentId` the parent of `projectId` would make a loop.
 *
 * Walked rather than trusted. A project that is its own ancestor makes every
 * roll-up recurse for ever, and the screen that would show it is the one a
 * person opens to find out why the page is hanging.
 */
async function wouldLoop(
  orgId: string,
  projectId: string,
  parentId: string,
): Promise<boolean> {
  let cursor: string | null = parentId;
  for (let depth = 0; cursor && depth < 50; depth++) {
    if (cursor === projectId) return true;
    const [row] = await db
      .select({ parentId: project.parentId })
      .from(project)
      .where(and(eq(project.id, cursor), eq(project.organizationId, orgId)))
      .limit(1);
    cursor = row?.parentId ?? null;
  }
  return false;
}

/**
 * Copying a job, as a function rather than only as a route.
 *
 * Extracted so the recurring schedule and the "start a new job from this one"
 * button run the same code. A second implementation of this would be a second
 * set of rules about which dates shift and who gets assigned, and the two
 * would agree until the day they did not.
 *
 * Returns either the copy or a reason with the status a route should answer,
 * because the caller that is not a route — the nightly job — has no `c` to
 * answer with.
 */
export async function copyProject(
  orgId: string,
  sourceId: unknown,
  body: Record<string, unknown> = {},
): Promise<
  | { ok: true; project: typeof project.$inferSelect; tasks: number }
  | { ok: false; error: string; status: 400 | 404 | 409 | 500 }
> {
  const source = await ownedProject(orgId, sourceId);
  if (!source) return { ok: false, error: "not found", status: 404 };

  const key = readKey(body.key ?? `${source.key}2`);
  if (typeof key !== "string")
    return { ok: false, error: key.error, status: 400 };

  const startsOn =
    asDayOrNothing(body.startsOn, "startsOn") ?? source.startsOn ?? null;
  /*
   * How far the whole plan moves, in working days, so relative gaps hold.
   *
   * It was calendar days, which is right only when the old start and the new
   * one fall on the same weekday and no shut day sits in either window. Every
   * other date in this module is counted on the business's working week, and a
   * copy counted on a different one put tasks on days nobody works.
   */
  const cal = await calendarFor(orgId);
  const from = source.startsOn;
  const shift = (day: string | null): string | null => {
    if (!day) return null;
    if (!from || !startsOn) return day;
    return shiftWorkingDays(day, from, startsOn, cal);
  };

  const contactId = await ownedContact(orgId, body.contactId);
  const companyId = await ownedCompany(orgId, body.companyId);
  const name = asText(body.name, "name", `${source.name} (copy)`).trim();

  /*
   * One transaction, from the claim of the key to the last parent link.
   *
   * The key is the claim: the recurring schedule reads a 409 as "this run
   * already happened" and moves on. Copied a row at a time outside a
   * transaction, a failure after the project row — a restart, a task that
   * would not insert — left a job with the key taken and half its tasks, and
   * every later run took the clash as proof the copy was whole. Now either
   * all of it lands or none of it does, and the key is free to try again.
   */
  try {
    return await db.transaction(async (tx) => {
      const [copy] = await tx
        .insert(project)
        .values({
          organizationId: orgId,
          name,
          key,
          description: source.description,
          status: "on_track",
          parentId: source.parentId,
          startsOn,
          endsOn: shift(source.endsOn),
          contactId,
          companyId,
          classId: source.classId,
          isTemplate: false,
        })
        .returning();
      if (!copy) throw new Error("the copy was not made");

      const statuses = await tx
        .select()
        .from(taskStatus)
        .where(
          and(
            eq(taskStatus.organizationId, orgId),
            eq(taskStatus.projectId, source.id),
          ),
        )
        .orderBy(taskStatus.position);
      /*
       * The columns come across; where the template's tasks sat in them does
       * not.
       *
       * A copy is next quarter's job, and none of it has started. Keeping each
       * task's column put a copy of a finished job straight into Done — with
       * no close date and progress at nought, because neither of those is
       * copied — so the board said finished and every figure said not begun.
       * Every task starts in the first column, which is where a new task
       * lands too.
       */
      let firstStatus: string | null = null;
      for (const s of statuses) {
        const [made] = await tx
          .insert(taskStatus)
          .values({
            organizationId: orgId,
            projectId: copy.id,
            label: s.label,
            position: s.position,
            isClosed: s.isClosed,
          })
          .returning();
        if (made && firstStatus === null) firstStatus = made.id;
      }

      const tasks = await tx
        .select()
        .from(task)
        .where(
          and(eq(task.organizationId, orgId), eq(task.projectId, source.id)),
        )
        .orderBy(task.number);
      const taskMap = new Map<string, string>();
      for (const t of tasks) {
        const [made] = await tx
          .insert(task)
          .values({
            organizationId: orgId,
            projectId: copy.id,
            number: t.number,
            subject: t.subject,
            description: t.description,
            type: t.type,
            statusId: firstStatus,
            priority: t.priority,
            // Deliberately unassigned: the copy is next quarter's job and may
            // be somebody else's. Carrying the assignee over is how a
            // template quietly books a person who has left.
            assigneeId: null,
            position: t.position,
            startsOn: shift(t.startsOn),
            endsOn: shift(t.endsOn),
            durationDays: t.durationDays,
            scheduling: t.scheduling,
            estimateMinutes: t.estimateMinutes,
            percentComplete: 0,
            billable: t.billable,
          })
          .returning();
        if (made) taskMap.set(t.id, made.id);
      }

      // Parents second, once every copy has an id to point at.
      for (const t of tasks) {
        if (!t.parentId) continue;
        const from = taskMap.get(t.id);
        const to = taskMap.get(t.parentId);
        if (from && to) {
          await tx
            .update(task)
            .set({ parentId: to })
            .where(and(eq(task.id, from), eq(task.organizationId, orgId)));
        }
      }

      return { ok: true as const, project: copy, tasks: taskMap.size };
    });
  } catch (err) {
    // The clash is thrown out of the transaction rather than answered inside
    // it: a failed insert aborts the transaction, and nothing after it runs.
    if (!isDuplicateKey(err)) throw err;
    return {
      ok: false,
      error: `a project already uses the key ${key}`,
      status: 409,
    };
  }
}

export function registerProjects(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/projects",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const archived = c.req.query("archived") === "yes";

      /*
       * Searches, sorts and pages the way every other list in the platform
       * does (`@sentrello/db/list-query`). Paging is opt-in: the pickers that
       * ask for every job — templates, the recurring form — never mention a
       * page and still get the lot, ordered as they always were.
       */
      const spec: ListSpec = {
        search: [project.name, project.key],
        sortable: {
          name: project.name,
          key: project.key,
          createdAt: project.createdAt,
          startsOn: project.startsOn,
        },
        defaultSort: { field: "createdAt", order: "desc" },
      };
      const params = listParams(c.req.query());
      const where = allConditions([
        eq(project.organizationId, orgId),
        archived ? undefined : isNull(project.archivedAt),
        c.req.query("templates") === "only"
          ? eq(project.isTemplate, true)
          : eq(project.isTemplate, false),
        searchCondition(spec, params.q),
      ]);

      const window = pageWindow(params);
      const rows = await (window
        ? db
            .select()
            .from(project)
            .where(where)
            .orderBy(...listOrderWith(spec, params, project.id))
            .limit(window.limit)
            .offset(window.offset)
        : db
            .select()
            .from(project)
            .where(where)
            .orderBy(...listOrderWith(spec, params, project.id)));
      const total = window
        ? ((
            await db
              .select({ total: countExpression })
              .from(project)
              .where(where)
          )[0]?.total ?? 0)
        : rows.length;

      /**
       * The money comes with the list, because otherwise nobody sees it.
       *
       * A job going over budget was only ever told to the person recording the
       * cost or the hour — it arrived on their screen, at that moment, and went
       * nowhere else. In a firm of nine the person on site is usually not the
       * person watching the money, so the one figure that most wants an
       * audience had a single viewer, in passing.
       *
       * `jobMoneyMany` is the function the warning and the money report already
       * use, asked about many jobs at once rather than once per job. Not a
       * second query written for this screen: two definitions of "over budget"
       * is how a list comes to disagree with the job it links to.
       */
      const money = await jobMoneyMany(
        orgId,
        rows.map((r) => r.id),
      );

      return c.json({
        projects: rows.map((r) => ({ ...r, money: money.get(r.id) })),
        total,
        ...(window ? { page: params.page, perPage: params.perPage } : {}),
      });
    },
  );

  /**
   * One project, with the figures the header shows.
   *
   * The counts come back with it rather than from three more requests: the
   * screen cannot draw its header without them, so fetching them separately
   * only guarantees the header appears after the rest of the page.
   */
  ctx.app.get(
    "/api/projects/:id",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext, next: Next) => {
      const orgId = activeOrganizationId(c.get("session"));
      /**
       * A word is not an id, and this route does not own it.
       *
       * `/api/projects/:id` matches `/api/projects/money` too, and modules
       * register before the routes they sit beside — so answering 404 here
       * takes every literal path under `/api/projects/` away from whatever
       * registers it later. That is exactly how this module's own money screen
       * came back empty, and how `pro-links` took `/healthz` off the server.
       *
       * Handing it back costs one comparison and needs no list of names to
       * keep up to date.
       */
      if (!isUuid(c.req.param("id"))) return next();
      const row = await ownedProject(orgId, c.req.param("id"));
      if (!row) return c.json({ error: "not found" }, 404);

      const [counts] = await db
        .select({
          tasks: sql<number>`count(*)::int`,
          closed: sql<number>`count(*) filter (where ${task.closedAt} is not null)::int`,
          estimate: sumCents(task.estimateMinutes),
        })
        .from(task)
        .where(and(eq(task.organizationId, orgId), eq(task.projectId, row.id)));

      const [logged] = await db
        .select({
          minutes: sumCents(timeEntry.minutes),
          cost: sumCents(timeEntry.costCents),
          unbilled:
            sql`coalesce(sum(${timeEntry.chargeCents}) filter (where ${timeEntry.billable} and ${unbilledHour}), 0)::bigint`.mapWith(
              centsFromDriver,
            ),
        })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            eq(timeEntry.projectId, row.id),
          ),
        );

      // Named here so the screen need not look them up in a list that stops
      // at a thousand customers.
      const [contactName, companyName] = await Promise.all([
        contactNames(orgId, [row.contactId]),
        companyNames(orgId, [row.companyId]),
      ]);

      return c.json({
        project: {
          ...row,
          contactName: row.contactId
            ? (contactName.get(row.contactId) ?? null)
            : null,
          companyName: row.companyId
            ? (companyName.get(row.companyId) ?? null)
            : null,
        },
        totals: {
          tasks: counts?.tasks ?? 0,
          tasksClosed: counts?.closed ?? 0,
          estimateMinutes: counts?.estimate ?? 0,
          loggedMinutes: logged?.minutes ?? 0,
          labourCostCents: logged?.cost ?? 0,
          // What could go on an invoice today. The figure a business asks for
          // most, and the one nothing else in the platform can answer.
          unbilledCents: logged?.unbilled ?? 0,
        },
      });
    },
  );

  ctx.app.post(
    "/api/projects",
    requireSession(),
    requirePermission({ projects: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, PROJECT_UNWRITABLE);

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "give the project a name" }, 400);

      const key = readKey(body.key ?? name.slice(0, 8));
      if (typeof key !== "string") return c.json(key, 400);

      const status = asText(body.status, "status", "on_track");
      if (!(PROJECT_STATUSES as readonly string[]).includes(status)) {
        return c.json({ error: "unknown status" }, 400);
      }

      let parentId: string | null = null;
      if (body.parentId) {
        const parent = await ownedProject(orgId, body.parentId);
        if (!parent) return c.json({ error: "unknown parent project" }, 400);
        parentId = parent.id;
      }

      // The key is unique per business, and colliding is the one failure a
      // person causes by hand rather than by accident.
      let row: typeof project.$inferSelect | undefined;
      try {
        [row] = await db
          .insert(project)
          .values({
            organizationId: orgId,
            name,
            key,
            description: asTextOrNothing(body.description, "description"),
            status,
            statusNote: asTextOrNothing(body.statusNote, "statusNote"),
            parentId,
            startsOn: asDayOrNothing(body.startsOn, "startsOn"),
            endsOn: asDayOrNothing(body.endsOn, "endsOn"),
            contactId: await ownedContact(orgId, body.contactId),
            companyId: await ownedCompany(orgId, body.companyId),
            classId: await ownedClass(orgId, body.classId),
            isTemplate: asFlag(body.isTemplate, "isTemplate", false),
          })
          .returning();
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        return c.json({ error: `a project already uses the key ${key}` }, 409);
      }
      if (!row) return c.json({ error: "the project was not created" }, 500);

      /**
       * A board with columns in it, on day one.
       *
       * A project created with no statuses has a board with no columns, which
       * looks broken rather than empty. These are a starting point a business
       * renames, not a workflow it is stuck with.
       */
      await db.insert(taskStatus).values(
        DEFAULT_STATUSES.map((s, i) => ({
          organizationId: orgId,
          projectId: row.id,
          label: s.label,
          position: i,
          isClosed: s.isClosed,
        })),
      );

      return c.json({ project: row }, 201);
    },
  );

  ctx.app.patch(
    "/api/projects/:id",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const existing = await ownedProject(orgId, c.req.param("id"));
      if (!existing) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json()) as Record<string, unknown>;
      refuseUnwritable(body, {
        ...PROJECT_UNWRITABLE,
        archivedAt: "is set by archiving — send archived: true or false",
      });
      const patch: Record<string, unknown> = { updatedAt: new Date() };

      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "give the project a name" }, 400);
        patch.name = name;
      }
      if (body.key !== undefined) {
        const key = readKey(body.key);
        if (typeof key !== "string") return c.json(key, 400);
        patch.key = key;
      }
      if (body.status !== undefined) {
        const status = asText(body.status, "status");
        if (!(PROJECT_STATUSES as readonly string[]).includes(status)) {
          return c.json({ error: "unknown status" }, 400);
        }
        patch.status = status;
      }
      // Each read for what it is: these were copied across unread, so `{}`
      // was stored as the words "[object Object]" and "next week" was a 500.
      for (const field of ["description", "statusNote"]) {
        if (body[field] !== undefined) {
          patch[field] = asTextOrNothing(body[field], field);
        }
      }
      for (const field of ["startsOn", "endsOn"]) {
        if (body[field] !== undefined) {
          patch[field] = asDayOrNothing(body[field], field);
        }
      }
      if (body.contactId !== undefined) {
        patch.contactId = await ownedContact(orgId, body.contactId);
      }
      if (body.companyId !== undefined) {
        patch.companyId = await ownedCompany(orgId, body.companyId);
      }
      if (body.classId !== undefined) {
        patch.classId = await ownedClass(orgId, body.classId);
      }
      if (body.parentId !== undefined) {
        if (!body.parentId) {
          patch.parentId = null;
        } else {
          const parent = await ownedProject(orgId, body.parentId);
          if (!parent) return c.json({ error: "unknown parent project" }, 400);
          if (parent.id === existing.id) {
            return c.json({ error: "a project cannot be its own parent" }, 400);
          }
          if (await wouldLoop(orgId, existing.id, parent.id)) {
            return c.json(
              { error: "that would make the project its own ancestor" },
              400,
            );
          }
          patch.parentId = parent.id;
        }
      }
      if (body.archived !== undefined) {
        patch.archivedAt = asFlag(body.archived, "archived", false)
          ? new Date()
          : null;
      }
      /**
       * A job can become one the business starts other jobs from, and stop
       * being one.
       *
       * Only creation accepted this, so a template could be made and never
       * unmade, and an existing job — which is what a business actually has
       * when it notices it does this every month — could never become one.
       */
      if (body.isTemplate !== undefined) {
        patch.isTemplate = asFlag(body.isTemplate, "isTemplate", false);
      }

      let row: typeof project.$inferSelect | undefined;
      try {
        [row] = await db
          .update(project)
          .set(patch)
          .where(
            and(eq(project.id, existing.id), eq(project.organizationId, orgId)),
          )
          .returning();
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        return c.json({ error: "that key is already in use" }, 409);
      }
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ project: row });
    },
  );

  /**
   * Deleting a project, which takes everything hanging off it.
   *
   * Refused outright once an hour has been invoiced from it. The row would go,
   * the invoice line would stay, and the business would have a charge on a
   * customer's bill that points at nothing — which is the kind of hole that is
   * found a year later by an accountant and cannot be filled in.
   */
  ctx.app.delete(
    "/api/projects/:id",
    requireSession(),
    requirePermission({ projects: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const existing = await ownedProject(orgId, c.req.param("id"));
      if (!existing) return c.json({ error: "not found" }, 404);

      const [invoiced] = await db
        .select({ id: timeEntry.id })
        .from(timeEntry)
        .where(
          and(
            eq(timeEntry.organizationId, orgId),
            eq(timeEntry.projectId, existing.id),
            sql`${timeEntry.invoiceLineId} is not null`,
          ),
        )
        .limit(1);
      if (invoiced) {
        return c.json(
          {
            error:
              "time from this project has been invoiced — archive it instead",
          },
          409,
        );
      }

      /*
       * A recorded cost is already in the books. Deleting its row would leave
       * the journal entry behind with nothing to say what it was for.
       */
      const [costed] = await db
        .select({ id: costEntry.id })
        .from(costEntry)
        .where(
          and(
            eq(costEntry.organizationId, orgId),
            eq(costEntry.projectId, existing.id),
          ),
        )
        .limit(1);
      if (costed) {
        return c.json(
          {
            error:
              "costs on this project are in your books — archive it instead",
          },
          409,
        );
      }

      /*
       * One transaction, so a failure partway leaves the project whole
       * rather than a project with half its children gone and the rest
       * pointing at it.
       */
      await db.transaction(async (tx) => {
        /**
         * Children first, named one at a time.
         *
         * Written out rather than looped over a list of tables, because the loop
         * has to ask each table whether it has a `projectId` — and the one that
         * does not (budget lines, which hang off a budget) would be silently
         * skipped by exactly the check meant to protect it.
         */
        const budgets = await tx
          .select({ id: budget.id })
          .from(budget)
          .where(
            and(
              eq(budget.organizationId, orgId),
              eq(budget.projectId, existing.id),
            ),
          );
        for (const b of budgets) {
          await tx
            .delete(budgetLine)
            .where(
              and(
                eq(budgetLine.organizationId, orgId),
                eq(budgetLine.budgetId, b.id),
              ),
            );
        }
        await tx
          .delete(budget)
          .where(
            and(
              eq(budget.organizationId, orgId),
              eq(budget.projectId, existing.id),
            ),
          );
        await tx
          .delete(costEntry)
          .where(
            and(
              eq(costEntry.organizationId, orgId),
              eq(costEntry.projectId, existing.id),
            ),
          );
        await tx
          .delete(timeEntry)
          .where(
            and(
              eq(timeEntry.organizationId, orgId),
              eq(timeEntry.projectId, existing.id),
            ),
          );
        /**
         * A view's columns hang off the view, the way budget lines hang off a
         * budget — so they go by view id and not by project id, which is the
         * shape of mistake this whole block was written out longhand to avoid
         * and then made anyway.
         */
        const views = await tx
          .select({ id: savedView.id })
          .from(savedView)
          .where(
            and(
              eq(savedView.organizationId, orgId),
              eq(savedView.projectId, existing.id),
            ),
          );
        for (const v of views) {
          await tx
            .delete(boardColumn)
            .where(
              and(
                eq(boardColumn.organizationId, orgId),
                eq(boardColumn.viewId, v.id),
              ),
            );
        }
        await tx
          .delete(savedView)
          .where(
            and(
              eq(savedView.organizationId, orgId),
              eq(savedView.projectId, existing.id),
            ),
          );

        /**
         * Everything that hangs off a task rather than off the project.
         *
         * Four tables carry a task id and no project id — what was said on a
         * task, who was watching it, and both ends of every dependency — so the
         * loop this block was written out longhand to avoid would have skipped
         * them and the longhand skipped them too. They outlived the job by a
         * year: a comment carries the name of whoever wrote it, which is a
         * person's words kept against a job that no longer exists.
         */
        const doomed = await tx
          .select({ id: task.id })
          .from(task)
          .where(
            and(
              eq(task.organizationId, orgId),
              eq(task.projectId, existing.id),
            ),
          );
        const ids = doomed.map((t) => t.id);
        if (ids.length) {
          await tx
            .delete(taskActivity)
            .where(
              and(
                eq(taskActivity.organizationId, orgId),
                inArray(taskActivity.taskId, ids),
              ),
            );
          await tx
            .delete(taskWatcher)
            .where(
              and(
                eq(taskWatcher.organizationId, orgId),
                inArray(taskWatcher.taskId, ids),
              ),
            );
          // Both ends: a dependency may cross projects, and the far end's task
          // is still there with a relation pointing at nothing.
          await tx
            .delete(taskRelation)
            .where(
              and(
                eq(taskRelation.organizationId, orgId),
                or(
                  inArray(taskRelation.fromTaskId, ids),
                  inArray(taskRelation.toTaskId, ids),
                ),
              ),
            );
        }

        /**
         * The links sent to the customer are revoked rather than deleted, the
         * way revoking one by hand is — "I sent them that in March" is a
         * question a deleted row cannot answer. What matters is that they stop
         * being live links with no project behind them.
         */
        await tx
          .update(projectShare)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(projectShare.organizationId, orgId),
              eq(projectShare.projectId, existing.id),
              isNull(projectShare.revokedAt),
            ),
          );

        await tx
          .delete(task)
          .where(
            and(
              eq(task.organizationId, orgId),
              eq(task.projectId, existing.id),
            ),
          );
        await tx
          .delete(taskStatus)
          .where(
            and(
              eq(taskStatus.organizationId, orgId),
              eq(taskStatus.projectId, existing.id),
            ),
          );
        await tx
          .delete(project)
          .where(
            and(eq(project.organizationId, orgId), eq(project.id, existing.id)),
          );
      });
      return c.json({ deleted: true });
    },
  );

  /**
   * A project copied from another, which is what a template is for.
   *
   * Tasks, statuses and their shape come across; time, costs and history do
   * not. Dates are shifted so the copy starts when the caller says rather than
   * when the original did — a template with last March's dates in it is a
   * template somebody has to correct by hand forty times.
   */
  ctx.app.post(
    "/api/projects/:id/copy",
    requireSession(),
    requirePermission({ projects: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const made = await copyProject(orgId, c.req.param("id"), body);
      if (!made.ok) return c.json({ error: made.error }, made.status);
      return c.json({ project: made.project, tasks: made.tasks }, 201);
    },
  );
}

/**
 * Where `ownedMember` should really live.
 *
 * It is written here because this repository cannot change Core, not because
 * this is the right home for it. The question "does this user id belong to
 * somebody who works at this organisation" is the Users module's, and at least
 * four places in the platform ask it in their own words already — this module
 * five times over, and the CRM every time it stores an owner on a record.
 *
 * What Core should export, from `@sentrello/db` beside the other tenancy
 * helpers or from the Users module itself:
 *
 *   organizationMember(orgId: string, userId: unknown): Promise<string | null>
 *
 * The same contract as this: the id back when the person is a member of that
 * organisation, null otherwise, and null for anything that is not a non-empty
 * string. One indexed read on `member (organization_id, user_id)`.
 *
 * Two things it should decide that this cannot decide alone. Whether a
 * suspended member — `member.disabledAt` set — may still be given new work:
 * this takes the permissive answer, since their existing tasks stay theirs and
 * a suspension is meant to be temporary. And whether the answer is worth
 * caching, which is a platform question and not a module one.
 *
 * When it lands, this function becomes a re-export and every call site here
 * keeps working unchanged.
 */
