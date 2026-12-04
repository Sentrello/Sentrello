import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { memberWith, signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import { project, timeEntry } from "./schema";

/**
 * A timesheet is your own.
 *
 * `projects:log-time` let anybody holding it book hours against a colleague,
 * re-price a colleague's day and delete it — every route checked the
 * permission and none checked whose hours they were. Now `log-time` is your
 * own hours and `projects:update` is everybody's, on every route that writes
 * one: logging, correcting and removing.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(projects);

let ownerHeaders: Headers;
let orgId: string;
let projectId: string;
/** Holds `log-time` and nothing that plans the job. */
let logger: { headers: Headers; userId: string };
/** Somebody else on the job, whose hours are not the logger's to touch. */
let colleague: { headers: Headers; userId: string };
/** Holds `log-time` and `update`: the foreman putting in the gang's day. */
let manager: { headers: Headers; userId: string };

const call = (who: Headers, path: string, method: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
    headers: who,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function hoursFor(who: Headers, userId?: string) {
  const res = await call(who, "/api/projects/time", "POST", {
    projectId,
    spentOn: "2026-10-05",
    minutes: 60,
    ...(userId ? { userId } : {}),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { entry: { id: string; userId: string } })
    .entry;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );

  const signUp = await signUpAsOwner({
    email: `own-hours-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerHeaders = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Own hours ${suffix}`, slug: `own-hours-${suffix}` },
    headers: ownerHeaders,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: ownerHeaders,
  });

  const made = await call(ownerHeaders, "/api/projects", "POST", {
    name: "Kitchen",
    key: `OH${suffix.slice(0, 3)}`.toUpperCase(),
  });
  expect(made.status).toBe(201);
  projectId = ((await made.json()) as { project: { id: string } }).project.id;

  const timesheet = { dashboard: ["read"], projects: ["read", "log-time"] };
  logger = await memberWith({
    organizationId: orgId,
    ownerHeaders,
    permission: timesheet,
    email: `logger-${suffix}@x.test`,
  });
  colleague = await memberWith({
    organizationId: orgId,
    ownerHeaders,
    permission: timesheet,
    email: `colleague-${suffix}@x.test`,
  });
  manager = await memberWith({
    organizationId: orgId,
    ownerHeaders,
    permission: {
      dashboard: ["read"],
      projects: ["read", "update", "log-time"],
    },
    email: `foreman-${suffix}@x.test`,
  });
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };
  for (const t of [timeEntry, project]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );
});

test("log-time alone logs, corrects and removes your own hours", async () => {
  const mine = await hoursFor(logger.headers);
  expect(mine.userId).toBe(logger.userId);
  // Naming yourself is the same as naming nobody.
  await hoursFor(logger.headers, logger.userId);

  const fixed = await call(
    logger.headers,
    `/api/projects/time/${mine.id}`,
    "PATCH",
    { minutes: 90 },
  );
  expect(fixed.status).toBe(200);
  const gone = await call(
    logger.headers,
    `/api/projects/time/${mine.id}`,
    "DELETE",
  );
  expect(gone.status).toBe(200);
});

test("log-time alone cannot book hours for somebody else", async () => {
  const res = await call(logger.headers, "/api/projects/time", "POST", {
    projectId,
    spentOn: "2026-10-05",
    minutes: 60,
    userId: colleague.userId,
  });
  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: string }).error).toContain(
    "projects: update",
  );
  const rows = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(eq(timeEntry.userId, colleague.userId));
  expect(rows).toHaveLength(0);
});

test("log-time alone cannot change or remove a colleague's hours", async () => {
  const theirs = await hoursFor(colleague.headers);

  const changed = await call(
    logger.headers,
    `/api/projects/time/${theirs.id}`,
    "PATCH",
    { minutes: 600 },
  );
  expect(changed.status).toBe(403);
  const removed = await call(
    logger.headers,
    `/api/projects/time/${theirs.id}`,
    "DELETE",
  );
  expect(removed.status).toBe(403);

  // Still there, still an hour: the point of refusing.
  const [row] = await db
    .select({ minutes: timeEntry.minutes })
    .from(timeEntry)
    .where(eq(timeEntry.id, theirs.id));
  expect(row?.minutes).toBe(60);
});

test("projects:update books, corrects and removes anybody's hours", async () => {
  const booked = await hoursFor(manager.headers, colleague.userId);
  expect(booked.userId).toBe(colleague.userId);

  const changed = await call(
    manager.headers,
    `/api/projects/time/${booked.id}`,
    "PATCH",
    { minutes: 120 },
  );
  expect(changed.status).toBe(200);
  const removed = await call(
    manager.headers,
    `/api/projects/time/${booked.id}`,
    "DELETE",
  );
  expect(removed.status).toBe(200);
});

/**
 * And reading them. Everybody's hours carry everybody's cost, and a cost per
 * hour is a wage; `projects:read` is held by everybody who logs time, so it
 * cannot be what opens the team's pay.
 */
test("read and log-time see their own hours in the report, and nobody else's", async () => {
  await hoursFor(colleague.headers);

  const everyone = await call(logger.headers, "/api/projects/time", "GET");
  expect(everyone.status).toBe(403);
  expect(((await everyone.json()) as { error: string }).error).toContain(
    "projects: update",
  );
  const theirs = await call(
    logger.headers,
    `/api/projects/time?userId=${colleague.userId}`,
    "GET",
  );
  expect(theirs.status).toBe(403);

  const own = await call(
    logger.headers,
    `/api/projects/time?userId=${logger.userId}`,
    "GET",
  );
  expect(own.status).toBe(200);
});

test("update or budget reads everybody's hours", async () => {
  const byManager = await call(manager.headers, "/api/projects/time", "GET");
  expect(byManager.status).toBe(200);

  const costing = await memberWith({
    organizationId: orgId,
    ownerHeaders,
    permission: { dashboard: ["read"], projects: ["read", "budget"] },
    email: `costing-${suffix}@x.test`,
  });
  const byBudget = await call(
    costing.headers,
    `/api/projects/time?userId=${colleague.userId}`,
    "GET",
  );
  expect(byBudget.status).toBe(200);
  const body = (await byBudget.json()) as { entries: unknown[] };
  expect(body.entries.length).toBeGreaterThan(0);
});

/**
 * A budget's labour lines are the same wage by another road.
 *
 * A line is a named person, a number of minutes and what those minutes cost,
 * priced from the rate card — so dividing one by the other read the person's
 * cost per hour off the Budgets screen, which `projects:read` opens, while the
 * rate card and the hours report refuse it. Without update or budget, a line
 * that is somebody else's keeps who and drops how long and how much.
 */
test("read alone does not read a colleague's rate off a budget line", async () => {
  const rate = await call(
    ownerHeaders,
    "/api/projects/settings/rates",
    "POST",
    {
      userId: colleague.userId,
      validFrom: "2026-01-01",
      costCents: 4321,
      chargeCents: 9000,
    },
  );
  expect(rate.status).toBeLessThan(300);
  const made = await call(
    ownerHeaders,
    `/api/projects/${projectId}/budgets`,
    "POST",
    {
      name: "Plan",
      pricedOn: "2026-09-01",
      lines: [{ kind: "labour", userId: colleague.userId, quantity: 600 }],
    },
  );
  expect(made.status).toBe(201);

  type Lines = {
    budgets: {
      lines: { userId: string; quantity?: number; amountCents?: number }[];
    }[];
  };
  const lineAs = async (who: Headers) => {
    const res = await call(who, `/api/projects/${projectId}/budgets`, "GET");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Lines;
    return body.budgets.flatMap((b) => b.lines)[0];
  };

  const seen = await lineAs(logger.headers);
  expect(seen?.userId).toBe(colleague.userId);
  expect(seen?.quantity).toBeUndefined();
  expect(seen?.amountCents).toBeUndefined();

  const planned = await lineAs(manager.headers);
  expect(planned?.quantity).toBe(600);
  expect(planned?.amountCents).toBe(43_210);
});
