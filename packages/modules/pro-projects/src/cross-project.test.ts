import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import {
  project,
  task,
  taskActivity,
  taskRelation,
  taskStatus,
} from "./schema";

/**
 * A job waiting on a different job.
 *
 * The builder cannot start the kitchen until the extension is watertight, and
 * those are two projects with two budgets and two customers. The reference
 * allows the dependency and so does this schema — `task_relations` carries no
 * project column, and the scheduler walks the relation without asking which
 * project the other end is in.
 *
 * So what is written here is not a new capability but the proof it exists,
 * because "it happens to work" and "it is meant to work" are different states
 * and only the second survives somebody tidying up. A future guard added to
 * the relation route "for consistency" with parent/child would take this away
 * silently, and this file is what stops that.
 *
 * Parent and child are deliberately NOT cross-project, and that is asserted
 * too: a phase is the shape of one job, and a task belonging to a phase in
 * another project would put one customer's work inside another's plan.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(projects);

let headers: Headers;
let orgId: string;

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

async function makeTask(projectId: string, body: Record<string, unknown>) {
  const res = await post(`/api/projects/${projectId}/tasks`, body);
  expect(res.status).toBe(201);
  return (await json<{ task: { id: string; startsOn: string | null } }>(res))
    .task;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  const signUp = await signUpAsOwner({
    email: `xproj-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `XProj ${suffix}`, slug: `xproj-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  for (const t of [taskActivity, taskRelation, task, taskStatus, project]) {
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
 * The whole point: a date in one job moves a date in another.
 */
test("a task can wait on a task in a different project", async () => {
  const extension = await makeProject(`EXT${suffix.slice(0, 2)}`.toUpperCase());
  const kitchen = await makeProject(`KIT${suffix.slice(0, 2)}`.toUpperCase());

  const watertight = await makeTask(extension.id, {
    subject: "Roof on and watertight",
    startsOn: "2026-09-07",
    durationDays: 3,
  });
  const firstFix = await makeTask(kitchen.id, {
    subject: "Kitchen first fix",
    startsOn: "2026-09-10",
    durationDays: 2,
  });

  const made = await post(`/api/projects/tasks/${watertight.id}/relations`, {
    kind: "precedes",
    toTaskId: firstFix.id,
  });
  expect(made.status).toBe(201);

  // Automatic, now that it has a predecessor — even one in another job.
  expect(
    (
      await patch(`/api/projects/tasks/${firstFix.id}`, {
        scheduling: "automatic",
      })
    ).status,
  ).toBe(200);

  // The extension slips by a week. The kitchen has to move with it.
  await patch(`/api/projects/tasks/${watertight.id}`, {
    startsOn: "2026-09-14",
    durationDays: 3,
  });

  const [after] = await db
    .select({ startsOn: task.startsOn })
    .from(task)
    .where(eq(task.id, firstFix.id));

  // Watertight now runs Mon 14th to Wed 16th; the kitchen starts Thu 17th.
  expect(after?.startsOn).toBe("2026-09-17");
});

/**
 * And a phase does not span jobs.
 *
 * The opposite rule, asserted so that "relations cross projects" is not read
 * as "everything does". A task inside another project's phase would put one
 * customer's work in another's plan and roll its dates into the wrong job.
 */
test("a task cannot be a child of a task in another project", async () => {
  const one = await makeProject(`AAA${suffix.slice(0, 2)}`.toUpperCase());
  const two = await makeProject(`BBB${suffix.slice(0, 2)}`.toUpperCase());

  const phase = await makeTask(one.id, {
    subject: "Their phase",
    type: "phase",
  });
  const mine = await makeTask(two.id, { subject: "My task" });

  const res = await patch(`/api/projects/tasks/${mine.id}`, {
    parentId: phase.id,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain(
    "unknown parent",
  );
});

/**
 * A relation still cannot reach outside the business.
 *
 * Crossing projects is allowed; crossing tenants is the failure every check in
 * this module exists to prevent, and loosening the first must not loosen the
 * second.
 */
test("a relation cannot reach a task in another business", async () => {
  const mine = await makeProject(`MIN${suffix.slice(0, 2)}`.toUpperCase());
  const myTask = await makeTask(mine.id, { subject: "Mine" });

  const other = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-xp-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: other.id },
    headers,
  });
  const theirs = await makeProject(`THR${suffix.slice(0, 2)}`.toUpperCase());
  const theirTask = await makeTask(theirs.id, { subject: "Theirs" });

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const res = await post(`/api/projects/tasks/${myTask.id}/relations`, {
    kind: "precedes",
    toTaskId: theirTask.id,
  });
  expect(res.status).toBe(400);

  // And nothing was written, rather than written and then refused.
  const rows = await db
    .select({ id: taskRelation.id })
    .from(taskRelation)
    .where(eq(taskRelation.fromTaskId, myTask.id));
  expect(rows).toHaveLength(0);

  for (const t of [taskRelation, task, taskStatus, project]) {
    await db
      .delete(t)
      .where(eq(t.organizationId, other.id))
      .catch(() => {});
  }
  await db
    .delete(schema.member)
    .where(eq(schema.member.organizationId, other.id));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, other.id));
});
