import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import {
  hourlyRate,
  project,
  task,
  taskStatus,
  taskWatcher,
  timeEntry,
} from "./schema";

/**
 * Every id this module keeps against a person has to be a person who works
 * here.
 *
 * Five columns hold a platform user id — a task's assignee, a rate card row, a
 * watcher, whose hours a time entry is, and whose time a budget line plans —
 * and not one of them was checked on the way in. The register called it inert
 * and worth doing "once watchers grow notifications". It was not inert: the
 * board and the planner resolved whatever id they were given straight out of
 * the user table, so writing a stranger's id onto a task printed that
 * stranger's name, from another business, on this one's screen.
 *
 * So the test is written against a real second business with a real second
 * person in it, and it asserts both halves: the write is refused, and the
 * screen that used to name them names nobody.
 *
 * Refused with 400, not normalised to nobody. A missing letterhead has a
 * correct answer and an assignee does not — quietly dropping it tells whoever
 * pressed the button that the work was assigned when it was not.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(projects);

let headers: Headers;
let orgId: string;
/** A real platform user, a member of another business and not of this one. */
let strangerId: string;
let strangerOrgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

async function makeProject(key: string) {
  const res = await post("/api/projects", { name: `Job ${key}`, key });
  expect(res.status).toBe(201);
  return (await json<{ project: { id: string } }>(res)).project;
}

async function makeTask(projectId: string) {
  const res = await post(`/api/projects/${projectId}/tasks`, {
    subject: "Fit the units",
  });
  expect(res.status).toBe(201);
  return (await json<{ task: { id: string } }>(res)).task;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );

  const signUp = await signUpAsOwner({
    email: `member-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Member ${suffix}`, slug: `member-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Somebody else entirely: their own sign-in, their own business, and a name
  // this one's screens must never be able to print.
  const theirs = await signUpAsOwner({
    email: `stranger-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Someone Else Entirely",
  });
  const theirCookie = theirs.headers.get("set-cookie");
  if (!theirCookie) throw new Error("the stranger got no session cookie");
  const theirHeaders = new Headers({
    cookie: theirCookie,
    "content-type": "application/json",
  });
  const theirOrg = await auth.api.createOrganization({
    body: { name: `Stranger ${suffix}`, slug: `stranger-${suffix}` },
    headers: theirHeaders,
  });
  if (!theirOrg) throw new Error("could not create the stranger's business");
  strangerOrgId = theirOrg.id;
  strangerId =
    (await auth.api.getSession({ headers: theirHeaders }))?.user?.id ?? "";
  if (!strangerId) throw new Error("the stranger has no user id");
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  for (const t of [
    timeEntry,
    taskWatcher,
    task,
    taskStatus,
    hourlyRate,
    project,
  ]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  for (const id of [orgId, strangerOrgId]) {
    await tidy(() =>
      db.delete(schema.member).where(eq(schema.member.organizationId, id)),
    );
    await tidy(() =>
      db.delete(schema.organizations).where(eq(schema.organizations.id, id)),
    );
  }
});

test("a task cannot be created assigned to somebody from another business", async () => {
  const p = await makeProject(`MA${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post(`/api/projects/${p.id}/tasks`, {
    subject: "Fit the units",
    assigneeId: strangerId,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("nobody here");
});

test("a task cannot be re-assigned to somebody from another business", async () => {
  const p = await makeProject(`MB${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(p.id);

  expect(
    (await patch(`/api/projects/tasks/${t.id}`, { assigneeId: strangerId }))
      .status,
  ).toBe(400);
  // And not through the board either: dragging a card onto a column is the
  // same write by another door, and it took the same id unchecked.
  expect(
    (await post(`/api/projects/tasks/${t.id}/move`, { assigneeId: strangerId }))
      .status,
  ).toBe(400);

  const after = await json<{ tasks: { assigneeId: string | null }[] }>(
    await req(`/api/projects/${p.id}/tasks`),
  );
  expect(after.tasks[0]?.assigneeId).toBeNull();
});

/**
 * The reason this stopped being inert before notifications arrived.
 */
test("a board columned by assignee cannot name somebody from another business", async () => {
  const p = await makeProject(`MC${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(p.id);

  // Written straight to the table, which is what a row made before the guard
  // looks like. The screen must still refuse to put a name to it.
  await db
    .update(task)
    .set({ assigneeId: strangerId })
    .where(eq(task.id, t.id));

  const board = await json<{ columns: { id: string | null; label: string }[] }>(
    await req(`/api/projects/${p.id}/board?groupBy=assignee`),
  );
  const theirs = board.columns.find((col) => col.id === strangerId);
  expect(theirs).toBeDefined();
  expect(theirs?.label).not.toContain("Someone Else Entirely");
});

test("a watcher has to be somebody who works here", async () => {
  const p = await makeProject(`MD${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(p.id);

  const res = await post(`/api/projects/tasks/${t.id}/watchers`, {
    userId: strangerId,
  });
  expect(res.status).toBe(400);

  const rows = await db
    .select({ userId: taskWatcher.userId })
    .from(taskWatcher)
    .where(eq(taskWatcher.taskId, t.id));
  expect(rows).toHaveLength(0);
});

test("hours cannot be booked against somebody from another business", async () => {
  const p = await makeProject(`ME${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post("/api/projects/time", {
    projectId: p.id,
    userId: strangerId,
    spentOn: "2026-09-07",
    minutes: 60,
  });
  expect(res.status).toBe(400);

  const rows = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(eq(timeEntry.projectId, p.id));
  expect(rows).toHaveLength(0);
});

test("the rate card cannot carry a rate for somebody from another business", async () => {
  const res = await post("/api/projects/settings/rates", {
    userId: strangerId,
    validFrom: "2026-01-01",
    costCents: 4500,
    chargeCents: 9000,
  });
  expect(res.status).toBe(400);

  // The business default is not a person, and still works.
  expect(
    (
      await post("/api/projects/settings/rates", {
        userId: "*",
        validFrom: "2026-01-01",
        costCents: 4500,
        chargeCents: 9000,
      })
    ).status,
  ).toBe(201);
});

test("a budget cannot plan somebody from another business's time", async () => {
  const p = await makeProject(`MF${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId: strangerId, quantity: 600 }],
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("nobody here");
});

/**
 * A labour line nobody has a rate for is refused rather than planned at
 * nought.
 *
 * Nought planned is not a small budget: `jobMoney` reads an unbudgeted job as
 * one that cannot go over, so a plan that priced to nothing switches off the
 * over-budget warning for the rest of the job — which is the one figure this
 * half of the module exists to give.
 */
test("a labour line with no rate behind it is refused, not priced at nought", async () => {
  const p = await makeProject(`MG${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    // Before the rate the test above set, so nothing is in force.
    pricedOn: "2025-06-01",
    lines: [{ kind: "labour", userId: "*", quantity: 600 }],
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("hourly rate");
});

test("a task assigned to somebody who has left can still be worked on", async () => {
  /*
   * The plan keeps who was on a job after they leave, and the screen sends every
   * field it drew — so saving a date on one of those tasks came back "nobody
   * here has that id", and the only way to touch it was to reassign it first.
   * Dragging its card between columns failed the same way.
   *
   * Planted straight into the table, which is what a task whose assignee has
   * since left looks like: the id is real, the membership is gone.
   */
  const p = await makeProject(`ML${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(p.id);
  await db
    .update(task)
    .set({ assigneeId: strangerId })
    .where(eq(task.id, t.id));

  const saved = await patch(`/api/projects/tasks/${t.id}`, {
    subject: "Fit the units",
    assigneeId: strangerId,
  });
  expect(saved.status).toBe(200);

  const moved = await post(`/api/projects/tasks/${t.id}/move`, {
    assigneeId: strangerId,
    position: 2,
  });
  expect(moved.status).toBe(200);

  // Still theirs, and still nobody new: a different outsider is refused.
  const [after] = await db
    .select({ assigneeId: task.assigneeId })
    .from(task)
    .where(eq(task.id, t.id));
  expect(after?.assigneeId).toBe(strangerId);
});

/**
 * Who may take somebody off a task.
 *
 * A watcher list is the path to notifications — the add route says so in its own
 * comment, and checks the id belongs to this business before anything can be
 * sent. The delete beside it took the id straight from the path and ran on
 * `projects: ["read"]`, so anybody who could open a task could quietly take a
 * colleague off it. The first that colleague knows is that they have stopped
 * hearing about their own work.
 *
 * Adding stays a read: putting somebody on a thread is how a team works, and it
 * is bounded to members of this business. Removing somebody else is not.
 */
test("a reader may stop watching a task themselves", async () => {
  const p = await makeProject(`MW${suffix.slice(0, 3)}`.toUpperCase());
  const task = await makeTask(p.id);
  const reader = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { dashboard: ["read"], projects: ["read"] },
    email: `watch-reader-${suffix}@x.test`,
  });

  const watching = await app.request(
    `http://localhost/api/projects/tasks/${task.id}/watchers`,
    {
      method: "POST",
      headers: reader.headers,
      body: JSON.stringify({}),
    },
  );
  expect(watching.status).toBe(201);

  const off = await app.request(
    `http://localhost/api/projects/tasks/${task.id}/watchers/${reader.userId}`,
    { method: "DELETE", headers: reader.headers },
  );
  expect(off.status).toBe(200);
});

test("but may not take a colleague off one", async () => {
  const p = await makeProject(`MX${suffix.slice(0, 3)}`.toUpperCase());
  const task = await makeTask(p.id);
  const reader = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { dashboard: ["read"], projects: ["read"] },
    email: `watch-reader2-${suffix}@x.test`,
  });
  const colleague = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { dashboard: ["read"], projects: ["read"] },
    email: `watch-colleague-${suffix}@x.test`,
  });

  // The colleague is watching, by their own hand.
  expect(
    (
      await app.request(
        `http://localhost/api/projects/tasks/${task.id}/watchers`,
        {
          method: "POST",
          headers: colleague.headers,
          body: JSON.stringify({}),
        },
      )
    ).status,
  ).toBe(201);

  const refused = await app.request(
    `http://localhost/api/projects/tasks/${task.id}/watchers/${colleague.userId}`,
    { method: "DELETE", headers: reader.headers },
  );
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "projects: update",
  );

  // Still watching, which is the point of refusing.
  const rows = await db
    .select({ userId: taskWatcher.userId })
    .from(taskWatcher)
    .where(eq(taskWatcher.taskId, task.id));
  expect(rows.map((r) => r.userId)).toContain(colleague.userId);
});

test("the owner may, because somebody has to be able to tidy up", async () => {
  const p = await makeProject(`MY${suffix.slice(0, 3)}`.toUpperCase());
  const task = await makeTask(p.id);
  const colleague = await memberWith({
    organizationId: orgId,
    ownerHeaders: headers,
    permission: { dashboard: ["read"], projects: ["read"] },
    email: `watch-colleague2-${suffix}@x.test`,
  });
  await app.request(`http://localhost/api/projects/tasks/${task.id}/watchers`, {
    method: "POST",
    headers: colleague.headers,
    body: JSON.stringify({}),
  });

  const removed = await req(
    `/api/projects/tasks/${task.id}/watchers/${colleague.userId}`,
    { method: "DELETE" },
  );
  expect(removed.status).toBe(200);
});
