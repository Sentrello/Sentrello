import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import {
  boardColumn,
  project,
  projectShare,
  savedView,
  task,
  taskStatus,
  timeEntry,
} from "./schema";
import { weekOf } from "./views";

/**
 * The ways of looking at the work, and the page the customer sees.
 *
 * The board tests are about one thing: a column has to stand for a field, or
 * dropping a card into it means nothing. The share tests are about the
 * opposite — a page reachable by anyone with the link, which must show what it
 * was told to and nothing else.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(projects);

let headers: Headers;
let orgId: string;
let userId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

async function makeProject(key: string) {
  const res = await post("/api/projects", { name: `Job ${key}`, key });
  expect(res.status).toBe(201);
  const { project: p } = await json<{ project: { id: string } }>(res);
  const { statuses } = await json<{
    statuses: { id: string; label: string }[];
  }>(await req(`/api/projects/${p.id}/statuses`));
  return { id: p.id, statuses };
}

async function makeTask(projectId: string, body: Record<string, unknown> = {}) {
  const res = await post(`/api/projects/${projectId}/tasks`, {
    subject: "A job",
    ...body,
  });
  expect(res.status).toBe(201);
  const { task: t } = await json<{ task: { id: string } }>(res);
  return t;
}

const readerRole = `project readers ${suffix}`;
let readerHeaders: Headers;
let readerId = "";

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  const signUp = await signUpAsOwner({
    email: `views-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Views ${suffix}`, slug: `views-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  userId = (await auth.api.getSession({ headers }))?.user?.id ?? "";

  /*
   * Somebody who may look at projects and nothing more, which is the role the
   * two refusals below are about.
   */
  await auth.api.createOrgRole({
    body: {
      organizationId: orgId,
      role: readerRole,
      permission: { dashboard: ["read"], projects: ["read"] },
    },
    headers,
  });
  const reader = await signUpAsOwner({
    email: `views-reader-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "A Reader",
  });
  readerId = reader.response.user.id;
  const readerCookie = reader.headers.get("set-cookie");
  if (!readerCookie) throw new Error("sign-up returned no session cookie");
  readerHeaders = new Headers({
    cookie: readerCookie,
    "content-type": "application/json",
  });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: readerId,
    role: readerRole,
    baseRole: readerRole,
    createdAt: new Date(),
  });
  // The membership was written after this session existed, so without this its
  // active organization is null and every check fails for that reason instead
  // of the one under test.
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: readerHeaders,
  });
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  await tidy(async () => {
    const views = await db
      .select({ id: savedView.id })
      .from(savedView)
      .where(eq(savedView.organizationId, orgId));
    for (const v of views) {
      await db.delete(boardColumn).where(eq(boardColumn.viewId, v.id));
    }
  });
  for (const t of [
    savedView,
    projectShare,
    timeEntry,
    task,
    taskStatus,
    project,
  ]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );
});

/**
 * A column stands for a field, and the board says which.
 */
test("a status board's columns are the statuses, and a drop sets statusId", async () => {
  const { id, statuses } = await makeProject(
    `BA${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const t = await makeTask(id, { subject: "Fit the units" });

  const board = await json<{
    columns: { id: string | null; label: string; taskIds: string[] }[];
    field: string | null;
  }>(await req(`/api/projects/${id}/board?groupBy=status`));

  expect(board.field).toBe("statusId");
  expect(board.columns.map((col) => col.label)).toContain("Done");
  // A new task sits in the first column, which is where it was put.
  const first = board.columns[0];
  expect(first?.taskIds).toContain(t.id);

  // And dropping it into Done really moves it.
  const done = statuses.find((s) => s.label === "Done");
  await post(`/api/projects/tasks/${t.id}/move`, { statusId: done?.id });
  const after = await json<{
    columns: { label: string; taskIds: string[] }[];
  }>(await req(`/api/projects/${id}/board?groupBy=status`));
  expect(after.columns.find((col) => col.label === "Done")?.taskIds).toContain(
    t.id,
  );
});

test("an assignee board columns by person, and a drop reassigns", async () => {
  const { id } = await makeProject(`AS${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, { subject: "Unassigned so far" });

  const before = await json<{
    field: string | null;
    columns: { label: string }[];
  }>(await req(`/api/projects/${id}/board?groupBy=assignee`));
  expect(before.field).toBe("assigneeId");
  // Nobody yet is a column, not an absence: work with no owner is the work a
  // board exists to surface.
  expect(before.columns.map((col) => col.label)).toContain("Nobody yet");

  await post(`/api/projects/tasks/${t.id}/move`, { assigneeId: userId });
  const after = await json<{
    columns: { id: string | null; taskIds: string[] }[];
  }>(await req(`/api/projects/${id}/board?groupBy=assignee`));
  expect(after.columns.find((col) => col.id === userId)?.taskIds).toContain(
    t.id,
  );
});

/**
 * A hand-made board changes nothing about the task.
 *
 * The reference's distinction between a basic board and an action board, and
 * the reason `field` comes back null: a screen that sent a move would be
 * writing a field the column does not stand for.
 */
test("a manual board has its own columns and sets no field", async () => {
  const { id } = await makeProject(`MB${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post("/api/projects/views", {
    name: "My way",
    projectId: id,
    display: "board",
    groupBy: "manual",
    shared: true,
  });
  expect(res.status).toBe(201);
  const { view } = await json<{ view: { id: string } }>(res);

  const cols = await db
    .select()
    .from(boardColumn)
    .where(eq(boardColumn.viewId, view.id));
  // A manual board with no columns is a blank screen.
  expect(cols.length).toBe(3);

  const board = await json<{
    field: string | null;
    columns: { label: string }[];
  }>(await req(`/api/projects/${id}/board?groupBy=manual&viewId=${view.id}`));
  expect(board.field).toBeNull();
  expect(board.columns.map((col) => col.label)).toEqual([
    "To do",
    "Doing",
    "Done",
  ]);
});

/**
 * A hand-made column holds this business's cards only. Another business's
 * task id is dropped exactly as an id nobody has is dropped.
 */
test("a column's order keeps no other business's task", async () => {
  const { id } = await makeProject(`MO${suffix.slice(0, 3)}`.toUpperCase());
  const mine = await makeTask(id);
  const other = `views-other-${suffix}`;
  await makeOrganization(other);
  try {
    const [theirProject] = await db
      .insert(project)
      .values({ organizationId: other, name: "Theirs", key: "THEIRS" })
      .returning();
    const [theirs] = await db
      .insert(task)
      .values({
        organizationId: other,
        projectId: theirProject?.id ?? "",
        number: 1,
        subject: "Theirs",
      })
      .returning();
    const made = await post("/api/projects/views", {
      name: "Mine only",
      projectId: id,
      display: "board",
      groupBy: "manual",
      shared: true,
    });
    const { view } = await json<{ view: { id: string } }>(made);
    const [col] = await db
      .select()
      .from(boardColumn)
      .where(eq(boardColumn.viewId, view.id))
      .limit(1);
    const res = await post(`/api/projects/columns/${col?.id ?? ""}/order`, {
      taskIds: [theirs?.id ?? "", mine.id, crypto.randomUUID()],
    });
    expect(res.status).toBe(200);
    const { column } = await json<{ column: { taskIds: string[] } }>(res);
    expect(column.taskIds).toEqual([mine.id]);
  } finally {
    await db.delete(task).where(eq(task.organizationId, other));
    await db.delete(project).where(eq(project.organizationId, other));
    await dropOrganization(other);
  }
});

test("a parent board shows immediate children only", async () => {
  const { id } = await makeProject(`PB${suffix.slice(0, 3)}`.toUpperCase());
  const phase = await makeTask(id, { subject: "First fix", type: "phase" });
  const child = await makeTask(id, { subject: "Wiring", parentId: phase.id });
  const grandchild = await makeTask(id, {
    subject: "Sockets",
    parentId: child.id,
  });

  const board = await json<{
    columns: { id: string | null; label: string; taskIds: string[] }[];
  }>(await req(`/api/projects/${id}/board?groupBy=parent`));

  const col = board.columns.find((x) => x.id === phase.id);
  expect(col?.taskIds).toContain(child.id);
  // A column showing both counts the same work twice.
  expect(col?.taskIds).not.toContain(grandchild.id);
});

/**
 * The board is how most tasks get closed, so it keeps the edit's rules.
 */
test("dragging a blocked card into Done is refused, as the edit refuses it", async () => {
  const { id, statuses } = await makeProject(
    `BK${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const done = statuses.find((s) => s.label === "Done");
  const blocker = await makeTask(id, { subject: "Pass the inspection" });
  const blocked = await makeTask(id, { subject: "Hand over the keys" });
  await post(`/api/projects/tasks/${blocker.id}/relations`, {
    kind: "blocks",
    toTaskId: blocked.id,
  });

  const res = await post(`/api/projects/tasks/${blocked.id}/move`, {
    statusId: done?.id,
  });
  expect(res.status).toBe(409);
  const [row] = await db
    .select({ closedAt: task.closedAt })
    .from(task)
    .where(eq(task.id, blocked.id));
  expect(row?.closedAt).toBeNull();
});

test("a card dragged into Done counts as finished in its phase", async () => {
  const { id, statuses } = await makeProject(
    `DN${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const done = statuses.find((s) => s.label === "Done");
  const phase = await makeTask(id, { subject: "Second fix", type: "phase" });
  const t = await makeTask(id, { subject: "Fit sockets", parentId: phase.id });

  await post(`/api/projects/tasks/${t.id}/move`, { statusId: done?.id });
  const rows = await db
    .select({ id: task.id, percentComplete: task.percentComplete })
    .from(task)
    .where(eq(task.projectId, id));
  expect(rows.find((r) => r.id === t.id)?.percentComplete).toBe(100);
  expect(rows.find((r) => r.id === phase.id)?.percentComplete).toBe(100);
});

test("dropping a card under another phase moves it there", async () => {
  const { id } = await makeProject(`PM${suffix.slice(0, 3)}`.toUpperCase());
  const first = await makeTask(id, { subject: "First fix", type: "phase" });
  const second = await makeTask(id, { subject: "Second fix", type: "phase" });
  const t = await makeTask(id, { subject: "Run cables", parentId: first.id });

  const res = await post(`/api/projects/tasks/${t.id}/move`, {
    parentId: second.id,
  });
  expect(res.status).toBe(200);
  const board = await json<{
    field: string | null;
    columns: { id: string | null; taskIds: string[] }[];
  }>(await req(`/api/projects/${id}/board?groupBy=parent`));
  expect(board.field).toBe("parentId");
  expect(board.columns.find((col) => col.id === second.id)?.taskIds).toContain(
    t.id,
  );
  expect(
    board.columns.find((col) => col.id === first.id)?.taskIds,
  ).not.toContain(t.id);

  // And the same refusals as the edit: a task cannot go under itself.
  expect(
    (await post(`/api/projects/tasks/${t.id}/move`, { parentId: t.id })).status,
  ).toBe(400);
});

/**
 * A private view is private.
 */
test("somebody else's private view is not in my list", async () => {
  const { id } = await makeProject(`PV${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/views", {
    name: "Mine only",
    projectId: id,
    display: "list",
  });
  await post("/api/projects/views", {
    name: "Everybody's",
    projectId: id,
    display: "list",
    shared: true,
  });

  // Mine, made by me, so both are visible to me.
  const mine = await json<{
    views: { name: string; ownerId: string | null }[];
  }>(await req(`/api/projects/views?projectId=${id}`));
  expect(mine.views.map((v) => v.name).sort()).toEqual([
    "Everybody's",
    "Mine only",
  ]);

  // Pretend it belongs to somebody else, and it disappears.
  await db
    .update(savedView)
    .set({ ownerId: "somebody-else" })
    .where(eq(savedView.name, "Mine only"));
  const after = await json<{ views: { name: string }[] }>(
    await req(`/api/projects/views?projectId=${id}`),
  );
  expect(after.views.map((v) => v.name)).toEqual(["Everybody's"]);
});

/**
 * "This week" on the Team screen is the business's week, not UTC's.
 *
 * Kiritimati is fourteen hours ahead: at noon UTC on Sunday 11 October it is
 * already Monday the 12th there, and the week is the 12th to the 16th. The
 * browser worked it out in UTC and showed the week before.
 */
test("this week is the week where the business is", async () => {
  expect(
    weekOf(dayIn(new Date("2026-10-11T12:00:00Z"), "Pacific/Kiritimati")),
  ).toEqual({ from: "2026-10-12", to: "2026-10-16" });
  expect(weekOf(dayIn(new Date("2026-10-11T12:00:00Z"), null))).toEqual({
    from: "2026-10-05",
    to: "2026-10-09",
  });

  // And the route asks the business's own zone.
  await db
    .update(schema.organizations)
    .set({ timezone: "Pacific/Kiritimati" })
    .where(eq(schema.organizations.id, orgId));
  try {
    const there = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Pacific/Kiritimati",
    }).format(new Date());
    const week = await json<{ from: string; to: string; today: string }>(
      await req("/api/projects/week"),
    );
    expect(week).toEqual({
      ...weekOf(new Date(`${there}T00:00:00Z`)),
      today: there,
    });
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});

/**
 * The planner's whole value is the number that says somebody is over.
 */
test("the planner counts a week's capacity and flags an overload", async () => {
  const { id } = await makeProject(`PL${suffix.slice(0, 3)}`.toUpperCase());
  // Five working days at 450 minutes is 2250 of capacity. Book 3000.
  const t = await makeTask(id, {
    subject: "More than a week of work",
    startsOn: "2026-09-07",
    durationDays: 5,
    estimateMinutes: 3000,
  });
  await post(`/api/projects/tasks/${t.id}/move`, { assigneeId: userId });

  const body = await json<{
    workingDays: number;
    capacityMinutes: number;
    people: { userId: string; bookedMinutes: number; overBy: number }[];
  }>(await req("/api/projects/planner?from=2026-09-07&to=2026-09-11"));

  expect(body.workingDays).toBe(5);
  expect(body.capacityMinutes).toBe(2250);
  const me = body.people.find((p) => p.userId === userId);
  expect(me?.bookedMinutes).toBe(3000);
  expect(me?.overBy).toBe(750);
});

test("a task that started before the window is still this week's work", async () => {
  const { id } = await makeProject(`OV${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, {
    subject: "Two weeks, started last Monday",
    startsOn: "2026-08-31",
    durationDays: 10,
    estimateMinutes: 600,
  });
  await post(`/api/projects/tasks/${t.id}/move`, { assigneeId: userId });

  const body = await json<{
    people: { userId: string; tasks: { id: string }[] }[];
  }>(await req("/api/projects/planner?from=2026-09-07&to=2026-09-11"));
  const me = body.people.find((p) => p.userId === userId);
  expect(me?.tasks.map((x) => x.id)).toContain(t.id);
});

/**
 * The page a customer opens, which needs no account and shows no money.
 */
test("a share link renders the plan to somebody with no session", async () => {
  const { id } = await makeProject(`SH${suffix.slice(0, 3)}`.toUpperCase());
  await makeTask(id, {
    subject: "First fix",
    type: "phase",
    startsOn: "2026-09-07",
    durationDays: 5,
  });
  await makeTask(id, { subject: "An internal sub-task" });

  const { share } = await json<{ share: { token: string } }>(
    await post(`/api/projects/${id}/share`, {}),
  );
  expect(share.token.length).toBeGreaterThan(20);

  // No headers at all: this is a stranger with the link.
  const res = await app.request(`http://localhost/p/${share.token}`);
  expect(res.status).toBe(200);
  const html = await res.text();

  expect(html).toContain("First fix");
  // Phases and milestones only. A customer did not ask for the to-do list.
  expect(html).not.toContain("An internal sub-task");
  expect(html).toContain("no login");
});

test("a revoked link stops working", async () => {
  const { id } = await makeProject(`RV${suffix.slice(0, 3)}`.toUpperCase());
  const { share } = await json<{ share: { id: string; token: string } }>(
    await post(`/api/projects/${id}/share`, {}),
  );

  expect((await app.request(`http://localhost/p/${share.token}`)).status).toBe(
    200,
  );
  await req(`/api/projects/shares/${share.id}`, { method: "DELETE" });

  const after = await app.request(`http://localhost/p/${share.token}`);
  expect(after.status).not.toBe(200);
});

/**
 * The share route sits at `/p/:token`, and must not eat anything else.
 *
 * A bare `/:token` at the root is how `pro-links` took `/healthz` off the
 * server this morning. This one is prefixed, and hands back a token that is
 * too short to be one rather than answering for it.
 */
test("the share route declines what is not a token", async () => {
  const res = await app.request("http://localhost/p/short");
  expect(res.status).not.toBe(200);
});

/**
 * The order of the cards inside one column, which is what a board is for.
 *
 * A field board's column is a value — a status, a person — and the order
 * inside it is `task.position`. Every read sorted by it and nothing had ever
 * written one, so the cards came out in creation order and dragging a card
 * within its own column did nothing at all. On a board, that gesture is how
 * somebody says "do this one first".
 */
test("cards in a column come back in the order they were put in", async () => {
  const { id } = await makeProject(`OR${suffix.slice(0, 3)}`.toUpperCase());
  const first = await makeTask(id, { subject: "Written first" });
  const second = await makeTask(id, { subject: "Written second" });
  const third = await makeTask(id, { subject: "Written third" });

  const columnOf = async () => {
    const board = await json<{ columns: { taskIds: string[] }[] }>(
      await req(`/api/projects/${id}/board?groupBy=status`),
    );
    return board.columns[0]?.taskIds ?? [];
  };

  // Creation order, which is the only order there has ever been.
  expect(await columnOf()).toEqual([first.id, second.id, third.id]);

  // Third to the top, the way dropping it on the first card would.
  const moved = await post("/api/projects/tasks/order", {
    taskIds: [third.id, first.id, second.id],
  });
  expect(moved.status).toBe(200);
  expect(await columnOf()).toEqual([third.id, first.id, second.id]);
});

/**
 * Another business's ids move nothing, and say so by being counted out.
 *
 * The update is scoped by organization, so this cannot write across the
 * boundary — the check is that it does not quietly claim to have.
 */
test("ids this business does not own are not moved", async () => {
  const { id } = await makeProject(`XO${suffix.slice(0, 3)}`.toUpperCase());
  const mine = await makeTask(id, { subject: "Mine" });
  const res = await post("/api/projects/tasks/order", {
    taskIds: [mine.id, "11111111-1111-4111-8111-111111111111"],
  });
  expect(res.status).toBe(200);
  expect(await json<{ moved: number }>(res)).toEqual({ moved: 1 });
});

/**
 * A view is either yours or everybody's, and that decides who may touch it.
 *
 * `savedView.ownerId` says so in its own comment — "Whose it is. Null means
 * everybody's" — and neither route read it. Creating and deleting both asked for
 * `projects: ["read"]`, so anybody who could open a project could put a view on
 * every colleague's screen, or delete the shared board the team works from along
 * with the hand-arranged columns underneath it. Nothing warned them and nothing
 * brings it back.
 */
test("a reader may save a view for themselves", async () => {
  const res = await app.request("http://localhost/api/projects/views", {
    method: "POST",
    headers: readerHeaders,
    body: JSON.stringify({ name: "Mine alone", display: "list" }),
  });
  expect(res.status).toBe(201);
  const { view } = (await res.json()) as { view: { ownerId: string | null } };
  expect(view.ownerId).toBe(readerId);
});

test("but not one that appears on everybody's screen", async () => {
  const res = await app.request("http://localhost/api/projects/views", {
    method: "POST",
    headers: readerHeaders,
    body: JSON.stringify({
      name: "For all of us",
      display: "list",
      shared: true,
    }),
  });
  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: string }).error).toContain(
    "projects: update",
  );
});

test("a reader may delete their own view", async () => {
  const made = await app.request("http://localhost/api/projects/views", {
    method: "POST",
    headers: readerHeaders,
    body: JSON.stringify({ name: "Throwaway", display: "list" }),
  });
  const { view } = (await made.json()) as { view: { id: string } };
  const gone = await app.request(
    `http://localhost/api/projects/views/${view.id}`,
    { method: "DELETE", headers: readerHeaders },
  );
  expect(gone.status).toBe(200);
});

test("not the shared one the team works from", async () => {
  const made = await app.request("http://localhost/api/projects/views", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "The team board",
      display: "board",
      shared: true,
    }),
  });
  expect(made.status).toBe(201);
  const { view } = (await made.json()) as { view: { id: string } };

  const refused = await app.request(
    `http://localhost/api/projects/views/${view.id}`,
    { method: "DELETE", headers: readerHeaders },
  );
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "everybody's",
  );

  // Still there, which is the point of refusing.
  const [still] = await db
    .select({ id: savedView.id })
    .from(savedView)
    .where(eq(savedView.id, view.id));
  expect(still?.id).toBe(view.id);
});

test("nor somebody else's private one", async () => {
  const made = await app.request("http://localhost/api/projects/views", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "The owner's own", display: "list" }),
  });
  const { view } = (await made.json()) as { view: { id: string } };
  const refused = await app.request(
    `http://localhost/api/projects/views/${view.id}`,
    { method: "DELETE", headers: readerHeaders },
  );
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "somebody else",
  );
});

/**
 * The pickers' people, for somebody who may plan a job and not run the Users
 * console.
 *
 * Every picker here asked `/api/users`, which needs `settings: update`; the
 * default managers policy does not hold it, so the Time screen's "Who" offered
 * only "Me". A reader of projects is enough to be told who works here by name.
 */
test("a projects reader is told who works here, without the Users console", async () => {
  const res = await app.request("http://localhost/api/projects/people", {
    headers: readerHeaders,
  });
  expect(res.status).toBe(200);
  const { people } = await json<{
    people: { userId: string; name: string; email?: string }[];
  }>(res);
  expect(people.map((p) => p.name).sort()).toEqual(["A Reader", "Owner"]);
  // Names, and nothing the Users screen keeps to itself.
  expect(Object.keys(people[0] ?? {}).sort()).toEqual(["name", "userId"]);
});
