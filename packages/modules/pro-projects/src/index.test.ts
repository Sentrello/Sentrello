import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, sql } from "@sentrello/db";
import { schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import {
  boardColumn,
  budget,
  budgetLine,
  costEntry,
  hourlyRate,
  project,
  projectShare,
  savedView,
  task,
  taskActivity,
  taskRelation,
  taskStatus,
  taskWatcher,
  timeEntry,
  workingDays,
} from "./schema";

/**
 * The module through its own routes, against a real database.
 *
 * What is checked here is not "does the endpoint answer" but the handful of
 * rules that being wrong about would cost a business money or a customer's
 * trust: an hour invoiced twice, a plan that ignores the weekend, a blocked
 * task closed anyway, and a hierarchy that eats itself.
 */
const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The other business these tests intrude on, which has to be a real one.
 *
 * Each of them proves the same thing — that an id belonging to somebody
 * else is refused — by planting a row under a foreign organization and
 * watching the route turn it down. Since 2026-09-27 every business table
 * has a foreign key to `organizations`, so the planting itself fails
 * unless that organization exists, and the test then fails for a reason
 * that has nothing to do with what it asserts.
 *
 * Made once per file and taken away at the end; the cascade removes
 * whatever was planted under it.
 */
const intruderTarget = `intruder-target-${suffix}`;
beforeAll(async () => {
  await makeOrganization(intruderTarget);
});
afterAll(async () => {
  await dropOrganization(intruderTarget);
});

/**
 * Entitled by the module, not the tier. Projects is bought on its own, so the
 * entitled instance here holds exactly a `pro-projects` entitlement — a gate
 * that asked about the tier instead would fail every request in this file.
 */
const app = registerForTest(
  projects,
  undefined,
  (need) => need.module === "pro-projects",
);

let headers: Headers;
let orgId: string;
let userId: string;
/**
 * The second business, cleaned up in `afterAll` rather than in the test.
 *
 * Cleaning it inside the test means an assertion failing above the cleanup
 * strands an organization in the shared test database — and a stray one there
 * is not an untidy row, it is six failures in another repo for a reason
 * nothing in them names. `afterAll` runs whatever the test did.
 */
let otherOrgId: string | null = null;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const patch = (path: string, body: unknown) =>
  req(path, { method: "PATCH", body: JSON.stringify(body) });

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A project, with its four default statuses already made. */
async function makeProject(key: string) {
  const res = await post("/api/projects", { name: `Job ${key}`, key });
  expect(res.status).toBe(201);
  const { project: p } = await json<{ project: { id: string } }>(res);
  const statuses = await json<{
    statuses: { id: string; label: string; position: number }[];
  }>(await req(`/api/projects/${p.id}/statuses`));
  return { id: p.id, statuses: statuses.statuses };
}

async function makeTask(projectId: string, body: Record<string, unknown> = {}) {
  const res = await post(`/api/projects/${projectId}/tasks`, {
    subject: "Fit the units",
    ...body,
  });
  expect(res.status).toBe(201);
  const { task: t } = await json<{ task: Record<string, unknown> }>(res);
  return t as {
    id: string;
    startsOn: string | null;
    endsOn: string | null;
    parentId: string | null;
  };
}

beforeAll(async () => {
  // The module owns its own Postgres schema, and nothing else creates it.
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );

  const signUp = await signUpAsOwner({
    email: `proj-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Proj ${suffix}`, slug: `proj-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const session = await auth.api.getSession({ headers });
  userId = session?.user?.id ?? "";
  if (!userId) throw new Error("no user id");
});

/**
 * Every delete on its own, and the organization whatever happens.
 *
 * An organization left in the test database is not an untidy row: the sign-in
 * log resolves an attempt against an unknown address to the oldest organization
 * there is, so a leftover from here becomes the one another repo's tests write
 * their events against and then cannot find. One `catch` per statement, and the
 * organization last, so a failure in any of them cannot strand it.
 */
afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };

  // Board columns hang off a view rather than the organization, so they are
  // cleared through the views this test owns rather than by org id.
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
    projectShare,
    savedView,
    costEntry,
    timeEntry,
    taskActivity,
    taskWatcher,
    taskRelation,
    task,
    taskStatus,
    hourlyRate,
  ]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(async () => {
    const budgets = await db
      .select({ id: budget.id })
      .from(budget)
      .where(eq(budget.organizationId, orgId));
    for (const b of budgets) {
      await db.delete(budgetLine).where(eq(budgetLine.budgetId, b.id));
    }
    await db.delete(budget).where(eq(budget.organizationId, orgId));
  });
  // The invoices `ownInvoiceLine` makes for marking hours billed.
  await tidy(async () => {
    const invoices = await db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId));
    for (const i of invoices) {
      await db
        .delete(schema.invoiceLines)
        .where(eq(schema.invoiceLines.invoiceId, i.id));
    }
    await db
      .delete(schema.invoices)
      .where(eq(schema.invoices.organizationId, orgId));
  });
  await tidy(() => db.delete(project).where(eq(project.organizationId, orgId)));
  await tidy(() =>
    db.delete(schema.contacts).where(eq(schema.contacts.organizationId, orgId)),
  );
  await tidy(() =>
    db
      .delete(schema.companies)
      .where(eq(schema.companies.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(workingDays).where(eq(workingDays.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );

  if (otherOrgId) {
    for (const t of [timeEntry, task, taskStatus, project]) {
      await tidy(() =>
        db.delete(t).where(eq(t.organizationId, otherOrgId as string)),
      );
    }
    await tidy(() =>
      db
        .delete(schema.member)
        .where(eq(schema.member.organizationId, otherOrgId as string)),
    );
    await tidy(() =>
      db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, otherOrgId as string)),
    );
  }
});

test("none of this exists without entitlement", async () => {
  // The loader never registers this bundle on an instance whose licence does
  // not name `pro-projects`, so these paths do not exist there at all. This
  // pins the second layer, per request: an entitlement that lapses while the
  // process runs takes the routes with it, without a restart. The lapsed
  // instance here still holds the Pro tier — Projects is bought on its own,
  // and a Pro licence that never bought it is the exact instance these
  // routes must not exist on. A gate that asked about the tier would answer
  // this instance 200.
  const { id: projectId } = await makeProject(
    `LP${suffix.slice(0, 3)}`.toUpperCase(),
  );

  const lapsed = registerForTest(
    projects,
    createModuleApp(),
    (need) => need.tier === "pro",
  );
  // One door per route file, each one the entitled app answers — `makeProject`
  // above and the loop below prove that — so a 404 from the lapsed app is the
  // gate and not a lookup coming up empty.
  for (const path of [
    "/api/projects", // projects.ts
    `/api/projects/${projectId}/tasks`, // tasks.ts
    "/api/projects/time", // time.ts
    "/api/projects/cost-types", // budgets.ts
    "/api/projects/views", // views.ts
    "/api/projects/schedules", // recurring.ts
    `/api/projects/${projectId}/share`, // shares.ts
    "/api/projects/settings/calendar", // settings.ts
  ]) {
    expect((await req(path)).status).toBe(200);
    const res = await lapsed.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(404);
  }

  // The public page goes the same way: on a lapsed instance the link a
  // customer was sent stops opening anything, exactly as on Free.
  const share = await json<{ share: { token: string } }>(
    await post(`/api/projects/${projectId}/share`, {}),
  );
  const page = await app.request(`http://localhost/p/${share.share.token}`);
  expect(page.status).toBe(200);
  const gone = await lapsed.request(`http://localhost/p/${share.share.token}`);
  expect(gone.status).toBe(404);
});

test("a project starts with a board that has columns in it", async () => {
  const { statuses } = await makeProject(
    `AA${suffix.slice(0, 3)}`.toUpperCase(),
  );
  // A board with no columns reads as broken rather than empty.
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses.some((s) => s.label === "Done")).toBe(true);
});

test("a project key has to be unique, and says so plainly", async () => {
  const key = `BB${suffix.slice(0, 3)}`.toUpperCase();
  await makeProject(key);
  const again = await post("/api/projects", { name: "Another", key });
  expect(again.status).toBe(409);
  expect((await json<{ error: string }>(again)).error).toContain(key);
});

/**
 * A shut day can be taken back off, and only this business's.
 *
 * Adding one was the only thing the screen could do, so a wrong date stayed
 * in every plan. Days in 2031 so no other test here plans across them; and a
 * second business with the same day shut keeps it.
 */
test("a shut day can be removed again, and only here", async () => {
  const other = await makeOrganization(`shut-${suffix}`);
  await db
    .insert(workingDays)
    .values({
      organizationId: other,
      weekdays: [1, 2, 3, 4, 5],
      holidays: ["2031-12-25"],
    })
    .onConflictDoNothing();
  try {
    const put = await req("/api/projects/settings/calendar", {
      method: "PUT",
      body: JSON.stringify({
        weekdays: [1, 2, 3, 4, 5],
        holidays: ["2031-12-25", "2031-12-26"],
      }),
    });
    expect(put.status).toBe(200);

    const gone = await req(
      "/api/projects/settings/calendar/holidays/2031-12-25",
      { method: "DELETE" },
    );
    expect(gone.status).toBe(200);
    const { calendar } = await json<{ calendar: { holidays: string[] } }>(gone);
    expect(calendar.holidays).toEqual(["2031-12-26"]);

    // The other business's Christmas is its own.
    const [theirs] = await db
      .select({ holidays: workingDays.holidays })
      .from(workingDays)
      .where(eq(workingDays.organizationId, other));
    expect(theirs?.holidays).toEqual(["2031-12-25"]);

    expect(
      (
        await req("/api/projects/settings/calendar/holidays/not-a-day", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
  } finally {
    await req("/api/projects/settings/calendar", {
      method: "PUT",
      body: JSON.stringify({ weekdays: [1, 2, 3, 4, 5], holidays: [] }),
    });
    await dropOrganization(other);
  }
});

/**
 * The weekend, through the routes rather than the arithmetic.
 *
 * `calendar.test.ts` proves the sums; this proves the route uses them.
 */
test("a three-day task starting Thursday finishes on the Monday", async () => {
  const { id } = await makeProject(`CC${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, { startsOn: "2026-09-03", durationDays: 3 });
  expect(t.startsOn).toBe("2026-09-03");
  expect(t.endsOn).toBe("2026-09-07");
});

test("a task dropped on a Saturday starts on the Monday", async () => {
  const { id } = await makeProject(`DD${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, { startsOn: "2026-09-05", durationDays: 1 });
  expect(t.startsOn).toBe("2026-09-07");
});

/**
 * The rule that makes `precedes` worth having.
 */
test("moving a predecessor moves an automatic successor", async () => {
  const { id } = await makeProject(`EE${suffix.slice(0, 3)}`.toUpperCase());
  const first = await makeTask(id, {
    subject: "First fix",
    startsOn: "2026-09-07",
    durationDays: 1,
  });
  const second = await makeTask(id, {
    subject: "Plaster",
    startsOn: "2026-09-08",
    durationDays: 1,
  });

  await post(`/api/projects/tasks/${first.id}/relations`, {
    kind: "precedes",
    toTaskId: second.id,
  });
  // Automatic only once it has a predecessor, which it now has.
  expect(
    (
      await patch(`/api/projects/tasks/${second.id}`, {
        scheduling: "automatic",
      })
    ).status,
  ).toBe(200);

  // Push the first task out by two days; the second must follow.
  await patch(`/api/projects/tasks/${first.id}`, {
    startsOn: "2026-09-09",
    durationDays: 1,
  });

  const [after] = await db
    .select({ startsOn: task.startsOn })
    .from(task)
    .where(eq(task.id, second.id));
  expect(after?.startsOn).toBe("2026-09-10");
});

test("a task with nothing to schedule from cannot be automatic", async () => {
  const { id } = await makeProject(`FF${suffix.slice(0, 3)}`.toUpperCase());
  const lonely = await makeTask(id, { subject: "On its own" });
  const res = await patch(`/api/projects/tasks/${lonely.id}`, {
    scheduling: "automatic",
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("predecessor");
});

test("a loop of predecessors is refused rather than survived", async () => {
  const { id } = await makeProject(`GG${suffix.slice(0, 3)}`.toUpperCase());
  const a = await makeTask(id, { subject: "A" });
  const b = await makeTask(id, { subject: "B" });
  await post(`/api/projects/tasks/${a.id}/relations`, {
    kind: "precedes",
    toTaskId: b.id,
  });
  const back = await post(`/api/projects/tasks/${b.id}/relations`, {
    kind: "precedes",
    toTaskId: a.id,
  });
  expect(back.status).toBe(400);
  expect((await json<{ error: string }>(back)).error).toContain("loop");
});

test("a task cannot become its own ancestor", async () => {
  const { id } = await makeProject(`HH${suffix.slice(0, 3)}`.toUpperCase());
  const parent = await makeTask(id, { subject: "Phase", type: "phase" });
  const child = await makeTask(id, { subject: "Child", parentId: parent.id });
  const res = await patch(`/api/projects/tasks/${parent.id}`, {
    parentId: child.id,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("ancestor");
});

/**
 * `blocks` is a label unless it stops something.
 */
test("a blocked task cannot be moved to a closed status", async () => {
  const { id, statuses } = await makeProject(
    `II${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const done = statuses.find((s) => s.label === "Done");
  if (!done) throw new Error("no closed status");

  const blocker = await makeTask(id, { subject: "Waiting on the survey" });
  const blocked = await makeTask(id, { subject: "Start on site" });
  await post(`/api/projects/tasks/${blocker.id}/relations`, {
    kind: "blocks",
    toTaskId: blocked.id,
  });

  const refused = await patch(`/api/projects/tasks/${blocked.id}`, {
    statusId: done.id,
  });
  expect(refused.status).toBe(409);

  // And once the blocker is finished, it goes through.
  await patch(`/api/projects/tasks/${blocker.id}`, { statusId: done.id });
  const allowed = await patch(`/api/projects/tasks/${blocked.id}`, {
    statusId: done.id,
  });
  expect(allowed.status).toBe(200);
});

/**
 * Progress weighted by effort, not counted.
 *
 * A parent with a two-hour task done and a two-week one untouched is not half
 * finished, and saying so is how a plan lies to whoever is reading it.
 */
test("a parent's progress is weighted by estimate, not by headcount", async () => {
  const { id } = await makeProject(`JJ${suffix.slice(0, 3)}`.toUpperCase());
  const parent = await makeTask(id, { subject: "Kitchen", type: "phase" });
  await makeTask(id, {
    subject: "Two hours, done",
    parentId: parent.id,
    estimateMinutes: 120,
  });
  const long = await makeTask(id, {
    subject: "Two weeks, untouched",
    parentId: parent.id,
    estimateMinutes: 4800,
  });

  const quick = await db
    .select({ id: task.id })
    .from(task)
    .where(
      sql`${task.parentId} = ${parent.id} and ${task.estimateMinutes} = 120`,
    );
  await patch(`/api/projects/tasks/${quick[0]?.id}`, { percentComplete: 100 });

  const [after] = await db
    .select({ percentComplete: task.percentComplete })
    .from(task)
    .where(eq(task.id, parent.id));

  // 120 of 4920 minutes: 2%, not 50%.
  expect(after?.percentComplete).toBe(2);
  void long;
});

/**
 * The money rules. These are the ones worth the most.
 */
test("an hour is priced at the rate in force on the day it was worked", async () => {
  const { id } = await makeProject(`KK${suffix.slice(0, 3)}`.toUpperCase());
  // £40/hr cost, £90/hr charge from January; a rise in October.
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-10-01",
    costCents: 5000,
    chargeCents: 11000,
  });

  const res = await post("/api/projects/time", {
    projectId: id,
    spentOn: "2026-09-07",
    minutes: 120,
  });
  expect(res.status).toBe(201);
  const { entry } = await json<{
    entry: { costCents: number; chargeCents: number };
  }>(res);

  // Two hours in September, at September's rate — not October's.
  expect(entry.costCents).toBe(8000);
  expect(entry.chargeCents).toBe(18000);
});

/**
 * The manager's half of the timesheet, which nothing called for months.
 *
 * `GET /api/projects/time` answers everybody's hours filtered by person, date
 * and billed state, with the cost, the charge and — the figure a business acts
 * on — what is earned and not yet invoiced. It had no caller in any screen in
 * either repository, and the reachability sweep passed it anyway: every project
 * page fetches `/api/projects/${id}`, whose shape a wildcard let stand for the
 * literal `time`. So the guard's green was the only evidence the report worked.
 *
 * It answered raw rows, which is the other half of why no screen could use it:
 * four columns of UUID is not a report. The project, the task and the person
 * are named here now, and a name rather than an id is what the screen is
 * asserted on.
 */
test("the time report names the person, filters, and totals what is unbilled", async () => {
  const { id } = await makeProject(`TR${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });

  // Two hours in the window, one outside it.
  for (const [spentOn, minutes] of [
    ["2026-09-07", 60],
    ["2026-09-08", 30],
    ["2026-08-01", 120],
  ] as const) {
    expect(
      (await post("/api/projects/time", { projectId: id, spentOn, minutes }))
        .status,
    ).toBe(201);
  }

  const window = await json<{
    entries: {
      entry: { minutes: number };
      projectKey: string | null;
      personName: string | null;
    }[];
    totals: {
      minutes: number;
      costCents: number;
      chargeCents: number;
      unbilledCents: number;
    };
  }>(
    await req(
      `/api/projects/time?projectId=${id}&userId=${userId}&from=2026-09-01&to=2026-09-30`,
    ),
  );

  expect(window.entries).toHaveLength(2);
  // A name, not the id it is stored as.
  expect(window.entries[0]?.personName).toBe("Owner");
  expect(window.entries[0]?.personName).not.toBe(userId);
  expect(window.entries[0]?.projectKey).toBeTruthy();

  // Ninety minutes at £40/£90 an hour: cost 6000, charge 13500, all of it
  // billable and none of it on an invoice yet.
  expect(window.totals.minutes).toBe(90);
  expect(window.totals.costCents).toBe(6000);
  expect(window.totals.chargeCents).toBe(13500);
  expect(window.totals.unbilledCents).toBe(13500);

  // Somebody else's id answers nothing rather than everybody's hours.
  const nobody = await json<{ entries: unknown[] }>(
    await req(
      `/api/projects/time?projectId=${id}&userId=${crypto.randomUUID()}&from=2026-09-01&to=2026-09-30`,
    ),
  );
  expect(nobody.entries).toHaveLength(0);

  // And the screen asks for it, with the filters it exposes.
  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/index.tsx`,
  ).text();
  expect(screen).toContain("/api/projects/time?from=");
  expect(screen).toContain("&unbilled=yes");
  expect(screen).toContain("Everyone's hours");
  expect(screen).toContain("{r.personName ?? ");
});

test("an hour on a task nobody is billed for cannot be made billable later", async () => {
  const { id } = await makeProject(`NB${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, { subject: "Snagging", billable: false });
  const made = await post("/api/projects/time", {
    taskId: t.id,
    spentOn: "2026-09-07",
    minutes: 60,
  });
  expect(made.status).toBe(201);
  const { entry } = await json<{ entry: { id: string; billable: boolean } }>(
    made,
  );
  expect(entry.billable).toBe(false);

  const edited = await json<{
    entry: { billable: boolean; chargeCents: number };
  }>(await patch(`/api/projects/time/${entry.id}`, { billable: true }));
  expect(edited.entry.billable).toBe(false);
  expect(edited.entry.chargeCents).toBe(0);
});

/** An invoice line of this business's own, for marking hours invoiced. */
async function ownInvoiceLine(): Promise<string> {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      number: `INV-T-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      currency: "USD",
    })
    .returning();
  if (!invoice) throw new Error("could not create the invoice");
  const [line] = await db
    .insert(schema.invoiceLines)
    .values({ invoiceId: invoice.id, description: "Hours", unitPriceCents: 0 })
    .returning();
  if (!line) throw new Error("could not create the invoice line");
  return line.id;
}

test("the same hour cannot be invoiced twice", async () => {
  const { id } = await makeProject(`LL${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  const made = await json<{ entry: { id: string } }>(
    await post("/api/projects/time", {
      projectId: id,
      spentOn: "2026-09-07",
      minutes: 60,
    }),
  );

  const first = await post("/api/projects/time/invoiced", {
    invoiceLineId: await ownInvoiceLine(),
    entryIds: [made.entry.id],
  });
  expect(first.status).toBe(200);
  expect((await json<{ invoiced: number }>(first)).invoiced).toBe(1);

  // A second attempt — on a different invoice — is refused, not ignored.
  const again = await post("/api/projects/time/invoiced", {
    invoiceLineId: await ownInvoiceLine(),
    entryIds: [made.entry.id],
  });
  expect(again.status).toBe(409);
  expect((await json<{ error: string }>(again)).error).toContain("already");
});

test("hours can never be marked against another organization's invoice line", async () => {
  const { id } = await makeProject(`LT${suffix.slice(0, 3)}`.toUpperCase());
  const made = await json<{ entry: { id: string } }>(
    await post("/api/projects/time", {
      projectId: id,
      spentOn: "2026-09-07",
      minutes: 60,
    }),
  );

  const [theirInvoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: intruderTarget,
      number: `INV-X-${suffix}`,
      status: "open",
      currency: "USD",
    })
    .returning();
  if (!theirInvoice) throw new Error("could not create the foreign invoice");
  const [theirLine] = await db
    .insert(schema.invoiceLines)
    .values({
      invoiceId: theirInvoice.id,
      description: "Theirs",
      unitPriceCents: 0,
    })
    .returning();
  if (!theirLine) throw new Error("could not create the foreign line");

  const res = await post("/api/projects/time/invoiced", {
    invoiceLineId: theirLine.id,
    entryIds: [made.entry.id],
  });
  expect(res.status).toBe(404);

  await db
    .delete(schema.invoiceLines)
    .where(eq(schema.invoiceLines.id, theirLine.id));
  await db
    .delete(schema.invoices)
    .where(eq(schema.invoices.id, theirInvoice.id));
});

test("an invoiced hour cannot be edited or deleted", async () => {
  const { id } = await makeProject(`MM${suffix.slice(0, 3)}`.toUpperCase());
  const made = await json<{ entry: { id: string } }>(
    await post("/api/projects/time", {
      projectId: id,
      spentOn: "2026-09-07",
      minutes: 60,
    }),
  );
  await post("/api/projects/time/invoiced", {
    invoiceLineId: await ownInvoiceLine(),
    entryIds: [made.entry.id],
  });

  expect(
    (await patch(`/api/projects/time/${made.entry.id}`, { minutes: 30 }))
      .status,
  ).toBe(409);
  expect(
    (await req(`/api/projects/time/${made.entry.id}`, { method: "DELETE" }))
      .status,
  ).toBe(409);
});

test("a day of hours in one entry is refused as a typo", async () => {
  const { id } = await makeProject(`NN${suffix.slice(0, 3)}`.toUpperCase());
  const res = await post("/api/projects/time", {
    projectId: id,
    spentOn: "2026-09-07",
    // 480 typed as 4800, which would go on an invoice.
    minutes: 4800,
  });
  expect(res.status).toBe(400);
});

test("hours on a non-billable task are not billable, whatever the entry says", async () => {
  const { id } = await makeProject(`OO${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(id, {
    subject: "Putting it right",
    billable: false,
  });
  const res = await post("/api/projects/time", {
    taskId: t.id,
    spentOn: "2026-09-07",
    minutes: 60,
    billable: true,
  });
  const { entry } = await json<{
    entry: { billable: boolean; chargeCents: number };
  }>(res);
  expect(entry.billable).toBe(false);
  expect(entry.chargeCents).toBe(0);
});

test("what can be invoiced is grouped by task, the way a bill reads", async () => {
  const { id } = await makeProject(`PP${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  const t = await makeTask(id, { subject: "Kitchen units" });
  for (const day of ["2026-09-07", "2026-09-08", "2026-09-09"]) {
    await post("/api/projects/time", {
      taskId: t.id,
      spentOn: day,
      minutes: 60,
    });
  }

  const { lines, totalCents } = await json<{
    lines: { subject: string; minutes: number; chargeCents: number }[];
    totalCents: number;
  }>(await req(`/api/projects/${id}/billable`));

  // Three hours on one task is one line, not three.
  expect(lines).toHaveLength(1);
  expect(lines[0]?.subject).toBe("Kitchen units");
  expect(lines[0]?.minutes).toBe(180);
  expect(totalCents).toBe(27000);
});

/**
 * A project whose hours are on a bill cannot be deleted.
 *
 * The row would go and the invoice line would stay, leaving a charge on a
 * customer's bill that points at nothing.
 */
test("a project with invoiced time refuses to be deleted", async () => {
  const { id } = await makeProject(`QQ${suffix.slice(0, 3)}`.toUpperCase());
  const made = await json<{ entry: { id: string } }>(
    await post("/api/projects/time", {
      projectId: id,
      spentOn: "2026-09-07",
      minutes: 60,
    }),
  );
  await post("/api/projects/time/invoiced", {
    invoiceLineId: await ownInvoiceLine(),
    entryIds: [made.entry.id],
  });

  const res = await req(`/api/projects/${id}`, { method: "DELETE" });
  expect(res.status).toBe(409);
  expect((await json<{ error: string }>(res)).error).toContain("archive");
});

/**
 * Another business's rows must never reach this one's plan.
 */
test("a project from another business is not found, not borrowed", async () => {
  const other = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-proj-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  otherOrgId = other.id;

  await auth.api.setActiveOrganization({
    body: { organizationId: other.id },
    headers,
  });
  const theirs = await makeProject(`ZZ${suffix.slice(0, 3)}`.toUpperCase());

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  expect((await req(`/api/projects/${theirs.id}`)).status).toBe(404);
  expect(
    (await post(`/api/projects/${theirs.id}/tasks`, { subject: "ours" }))
      .status,
  ).toBe(404);

  // Cleaned up here rather than in afterAll, which only knows about one org.
  for (const t of [taskStatus, task, project]) {
    await db.delete(t).where(eq(t.organizationId, other.id));
  }
  await db
    .delete(schema.member)
    .where(eq(schema.member.organizationId, other.id));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, other.id));
});

/**
 * Copying a job, which had no test and is about to be the engine of another
 * feature.
 *
 * Recurring projects are this route on a timer, so what it does needs pinning
 * before anything else depends on it: the whole plan moves by the difference
 * between the two start dates so the gaps between jobs hold, statuses are
 * remade on the copy and every task starts in the first of them — the copy is
 * work nobody has begun — and nobody is assigned: a template that carries its
 * assignee over quietly books a person who may have left.
 */
test("a copy shifts the whole plan and keeps the gaps between jobs", async () => {
  const { id, statuses } = await makeProject(
    `CP${suffix.slice(0, 3)}`.toUpperCase(),
  );
  await patch(`/api/projects/${id}`, { startsOn: "2026-09-07" });

  const doing = statuses[1] ?? statuses[0];
  const first = await makeTask(id, {
    subject: "Strip out",
    startsOn: "2026-09-07",
    durationDays: 2,
    statusId: doing?.id,
  });
  await makeTask(id, {
    subject: "Fit the units",
    startsOn: "2026-09-14",
    durationDays: 3,
  });
  // Somebody is on the original, and must not be on the copy.
  await patch(`/api/projects/tasks/${first.id}`, { assigneeId: userId });

  const made = await post(`/api/projects/${id}/copy`, {
    name: "Next quarter",
    key: `CQ${suffix.slice(0, 3)}`.toUpperCase(),
    startsOn: "2026-10-05",
  });
  expect(made.status).toBe(201);
  const { project: copy } = await json<{ project: { id: string } }>(made);

  const { tasks } = await json<{
    tasks: {
      subject: string;
      startsOn: string | null;
      assigneeId: string | null;
      statusId: string | null;
    }[];
  }>(await req(`/api/projects/${copy.id}/tasks`));

  const strip = tasks.find((t) => t.subject === "Strip out");
  const units = tasks.find((t) => t.subject === "Fit the units");

  // Four weeks later, and the week between them is still a week.
  expect(strip?.startsOn).toBe("2026-10-05");
  expect(units?.startsOn).toBe("2026-10-12");

  // Nobody carried over.
  expect(strip?.assigneeId).toBeNull();

  /*
   * The columns are the copy's own, and every task starts in the first.
   *
   * "Strip out" sat in the template's second column. It kept it until 9
   * October, which put a copy of a finished job straight into Done with
   * progress at nought and no close date.
   */
  const copied = await json<{
    statuses: { id: string; label: string; position: number }[];
  }>(await req(`/api/projects/${copy.id}/statuses`));
  const opening = [...copied.statuses].sort(
    (a, b) => a.position - b.position,
  )[0];
  expect(doing?.id).not.toBe(statuses[0]?.id);
  expect(tasks.map((t) => t.statusId)).toEqual(
    tasks.map(() => opening?.id ?? null),
  );
  expect(strip?.statusId).not.toBe(doing?.id);
});

/**
 * A copy moves in working days, as every other date in the module is counted.
 *
 * A template starting on a Monday, copied to start on a Thursday. Its
 * Wednesday task is the third working day of the job, so it is the third
 * working day of the copy: the following Monday. Moved by calendar days it
 * landed on a Saturday and finished on the Sunday.
 */
test("a copy keeps each task's working day in the job, across a weekend", async () => {
  const { id } = await makeProject(`CW${suffix.slice(0, 3)}`.toUpperCase());
  await patch(`/api/projects/${id}`, { startsOn: "2026-09-07" });
  await makeTask(id, {
    subject: "Second fix",
    startsOn: "2026-09-09",
    durationDays: 2,
  });

  const made = await post(`/api/projects/${id}/copy`, {
    name: "Thursday start",
    key: `CX${suffix.slice(0, 3)}`.toUpperCase(),
    startsOn: "2026-10-08",
  });
  expect(made.status).toBe(201);
  const { project: copy } = await json<{ project: { id: string } }>(made);
  const { tasks } = await json<{
    tasks: { subject: string; startsOn: string; endsOn: string }[];
  }>(await req(`/api/projects/${copy.id}/tasks`));
  const fix = tasks.find((t) => t.subject === "Second fix");
  expect(fix?.startsOn).toBe("2026-10-12");
  expect(fix?.endsOn).toBe("2026-10-13");
});

/** And a key already in use is refused rather than silently made unique. */
test("a copy onto a key that exists is refused", async () => {
  const key = `CK${suffix.slice(0, 3)}`.toUpperCase();
  const { id } = await makeProject(key);
  const other = await makeProject(`CL${suffix.slice(0, 3)}`.toUpperCase());
  expect(other.id).toBeTruthy();

  const res = await post(`/api/projects/${id}/copy`, { key });
  expect(res.status).toBe(409);
  expect((await json<{ error: string }>(res)).error).toContain(key);
});

/**
 * A copy that fails partway leaves nothing behind.
 *
 * The second task is made to refuse its insert, after the project row and the
 * first task have gone in. Copied outside a transaction, the job stayed with
 * its key taken and one task of two, and the recurring schedule read that key
 * as proof the run had happened.
 */
test("a copy that fails partway leaves no half-copied project", async () => {
  const key = `CA${suffix.slice(0, 3)}`.toUpperCase();
  const { id } = await makeProject(key);
  await makeTask(id, { subject: "First, copies fine" });
  const poison = `refuse-on-copy-${suffix}`;
  await makeTask(id, { subject: poison });

  // Made after the source's tasks, so it fires only on the copy's rows.
  const fn = `projects.refuse_copy_${suffix}`;
  await db.execute(
    sql.raw(`
      CREATE FUNCTION ${fn}() RETURNS trigger AS $$
      BEGIN
        IF NEW.subject = '${poison}' THEN RAISE EXCEPTION 'refused'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_copy_${suffix} BEFORE INSERT ON projects.tasks
        FOR EACH ROW EXECUTE FUNCTION ${fn}();
    `),
  );
  const copyKey = `CB${suffix.slice(0, 3)}`.toUpperCase();
  try {
    const res = await post(`/api/projects/${id}/copy`, { key: copyKey });
    expect(res.status).toBe(500);
  } finally {
    await db.execute(
      sql.raw(`
        DROP TRIGGER refuse_copy_${suffix} ON projects.tasks;
        DROP FUNCTION ${fn}();
      `),
    );
  }

  const left = await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.key, copyKey));
  expect(left).toEqual([]);
});

/**
 * Who the job is for, which is the connection the whole module is built around.
 *
 * A project carries a company or a contact so the job shows on the customer's
 * record and the ledger can answer whether it paid. The column has been there
 * since the first commit and the API has always accepted it — and no screen set
 * it or showed it, while the module's audit recorded the customer link as done.
 *
 * The reachability sweep agreed, because `PATCH /api/projects/:id` *is* reached
 * — by the status dropdown. A route being called says nothing about which of
 * its fields anybody can reach.
 *
 * Either, neither or both, which is what the column says and what the work is
 * like: a kitchen can be for Fairview Ltd, for the person who works there, for
 * both, or for nobody. Setting one must not quietly unpick the other.
 */
test("a job can be attached to a company and a person, and to neither", async () => {
  const p = await makeProject(`WHO${suffix.slice(0, 3)}`.toUpperCase());

  const [company] = await db
    .insert(schema.companies)
    .values({ organizationId: orgId, name: `Fairview ${suffix}` })
    .returning();
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Okafor ${suffix}` })
    .returning();
  if (!company || !contact) throw new Error("no customer to attach");

  await patch(`/api/projects/${p.id}`, { companyId: company.id });
  await patch(`/api/projects/${p.id}`, { contactId: contact.id });

  const both = await json<{
    projects: {
      id: string;
      companyId: string | null;
      contactId: string | null;
    }[];
  }>(await req("/api/projects"));
  const row = both.projects.find((x) => x.id === p.id);
  // Setting the person must not have unpicked the company.
  expect(row?.companyId).toBe(company.id);
  expect(row?.contactId).toBe(contact.id);

  // And a job can go back to being for nobody — the yard's own shelving.
  await patch(`/api/projects/${p.id}`, { companyId: null, contactId: null });
  const after = await json<{
    projects: {
      id: string;
      companyId: string | null;
      contactId: string | null;
    }[];
  }>(await req("/api/projects"));
  const cleared = after.projects.find((x) => x.id === p.id);
  expect(cleared?.companyId).toBeNull();
  expect(cleared?.contactId).toBeNull();
});

/**
 * The job names who it is for, so the screen can show it.
 *
 * The boxes on the job were filled from the whole contacts and companies
 * lists, which stop at a thousand: a job for the thousand and first customer
 * read "Nobody yet". The detail carries the names, and the boxes search.
 */
test("a job's detail names the company and person it is for", async () => {
  const p = await makeProject(`NAM${suffix.slice(0, 3)}`.toUpperCase());
  const [company] = await db
    .insert(schema.companies)
    .values({ organizationId: orgId, name: `Named Co ${suffix}` })
    .returning();
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Named Person ${suffix}` })
    .returning();
  if (!company || !contact) throw new Error("no customer to attach");
  await patch(`/api/projects/${p.id}`, {
    companyId: company.id,
    contactId: contact.id,
  });

  const { project } = await json<{
    project: { companyName: string | null; contactName: string | null };
  }>(await req(`/api/projects/${p.id}`));
  expect(project.companyName).toBe(`Named Co ${suffix}`);
  expect(project.contactName).toBe(`Named Person ${suffix}`);
});

/**
 * Archiving, and finding what was archived.
 *
 * The job dialog's delete refusal has always said "archive it instead" and
 * there was no archive control; `body.archived` was accepted and never sent.
 * Half a feature is worse than none here — a job that vanishes from the only
 * list with no way to ask for it back is indistinguishable from one that was
 * deleted, on a screen whose whole point is that deleting is refused.
 */
test("an archived job leaves the list and can be asked for", async () => {
  const p = await makeProject(`AR${suffix.slice(0, 3)}`.toUpperCase());

  await patch(`/api/projects/${p.id}`, { archived: true });

  const current = await json<{ projects: { id: string }[] }>(
    await req("/api/projects"),
  );
  expect(current.projects.map((x) => x.id)).not.toContain(p.id);

  const archived = await json<{
    projects: { id: string; archivedAt: string | null }[];
  }>(await req("/api/projects?archived=yes"));
  const found = archived.projects.find((x) => x.id === p.id);
  expect(found).toBeTruthy();
  expect(found?.archivedAt).toBeTruthy();

  // And back again, which is what makes archiving safe to press.
  await patch(`/api/projects/${p.id}`, { archived: false });
  const back = await json<{ projects: { id: string }[] }>(
    await req("/api/projects"),
  );
  expect(back.projects.map((x) => x.id)).toContain(p.id);
});

/**
 * The jobs list pages the way every other list in the platform does.
 *
 * Salted names keep this test's rows separable from every job the suite
 * above creates, so the totals here are its own — and the unpaged callers
 * (the pickers) must keep getting everything.
 */
test("the jobs list searches, sorts and pages", async () => {
  const salt = crypto.randomUUID().slice(0, 6).toUpperCase();
  await post("/api/projects", { name: `Alpha ${salt}`, key: `LA${salt}` });
  await post("/api/projects", { name: `Beta ${salt}`, key: `LB${salt}` });
  await post("/api/projects", { name: `Gamma ${salt}`, key: `LC${salt}` });

  const first = await json<{ projects: { name: string }[]; total: number }>(
    await req(`/api/projects?q=${salt}&sort=name&order=asc&page=1&perPage=2`),
  );
  expect(first.total).toBe(3);
  expect(first.projects.map((x) => x.name)).toEqual([
    `Alpha ${salt}`,
    `Beta ${salt}`,
  ]);

  const second = await json<{ projects: { name: string }[] }>(
    await req(`/api/projects?q=${salt}&sort=name&order=asc&page=2&perPage=2`),
  );
  expect(second.projects.map((x) => x.name)).toEqual([`Gamma ${salt}`]);

  // A caller that never mentions a page still gets everything, money and all.
  const all = await json<{
    projects: { name: string; money?: unknown }[];
    total: number;
  }>(await req(`/api/projects?q=${salt}`));
  expect(all.projects).toHaveLength(3);
  expect(all.total).toBe(3);
  expect(all.projects.every((x) => x.money !== undefined)).toBe(true);
});

/**
 * Priority and scheduling: both recorded in the parity table as built, and
 * neither reachable until now.
 */
test("a task's priority and scheduling mode can be set", async () => {
  const p = await makeProject(`PS${suffix.slice(0, 3)}`.toUpperCase());
  const t = await makeTask(p.id);

  await patch(`/api/projects/tasks/${t.id}`, { priority: 4 });
  const raised = await json<{ tasks: { id: string; priority: number }[] }>(
    await req(`/api/projects/${p.id}/tasks`),
  );
  expect(raised.tasks.find((x) => x.id === t.id)?.priority).toBe(4);

  /**
   * Automatic is refused where there is nothing to derive from, which is the
   * server's own rule and the reason the control's hint says so: a mode that
   * kept whatever dates it had would be lying about what it does.
   */
  const refused = await patch(`/api/projects/tasks/${t.id}`, {
    scheduling: "automatic",
  });
  expect(refused.status).toBe(400);
});

/**
 * A job the business starts other jobs from.
 *
 * The flag, the `?templates=only` filter and a copy route that shifts every
 * date all existed since the module was written, and nothing could set the
 * flag — only creation accepted it, so a template could be made and never
 * unmade, and the job a business actually has when it notices it does this
 * every month could never become one.
 */
test("a job can be kept as a template and started from", async () => {
  const p = await makeProject(`TP${suffix.slice(0, 3)}`.toUpperCase());
  await makeTask(p.id);

  await patch(`/api/projects/${p.id}`, { isTemplate: true });

  // Out of the working list, into the one you pick from.
  const working = await json<{ projects: { id: string }[] }>(
    await req("/api/projects"),
  );
  expect(working.projects.map((x) => x.id)).not.toContain(p.id);

  const templates = await json<{ projects: { id: string }[] }>(
    await req("/api/projects?templates=only"),
  );
  expect(templates.projects.map((x) => x.id)).toContain(p.id);

  // And starting one brings the work across as an ordinary job.
  const started = await post(`/api/projects/${p.id}/copy`, {
    name: "Kitchen for Mrs Okafor",
    key: `TQ${suffix.slice(0, 3)}`.toUpperCase(),
    startsOn: "2026-10-01",
  });
  expect(started.status).toBe(201);
  const made = await json<{
    project: { id: string; isTemplate: boolean };
    tasks: number;
  }>(started);
  expect(made.tasks).toBe(1);
  // The copy is a job, not another template — otherwise every job started from
  // one would disappear from the list it belongs in.
  expect(made.project.isTemplate).toBe(false);

  const after = await json<{ projects: { id: string }[] }>(
    await req("/api/projects"),
  );
  expect(after.projects.map((x) => x.id)).toContain(made.project.id);
});

/**
 * Deleting a job took the tables that carry a project id, and only those.
 *
 * The block is written out longhand rather than looped, and its own comment
 * says why: a loop would have to ask each table whether it has a `projectId`,
 * and the one that does not would be silently skipped by exactly the check
 * meant to protect it. Four tables were skipped anyway — what was said on a
 * task, who was watching it, a view's columns and both ends of every
 * dependency — because they hang off a task or a view rather than off the job.
 *
 * The comments are the ones that matter: they carry the name of whoever wrote
 * them, so they are a person's words kept against a job that no longer exists
 * and that nothing will ever read or delete.
 */
test("deleting a job takes what hangs off its tasks, not only what names it", async () => {
  const { id: keptId } = await makeProject(
    `RA${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const { id: doomedId } = await makeProject(
    `RB${suffix.slice(0, 3)}`.toUpperCase(),
  );

  const kept = await makeTask(keptId, { subject: "Stays behind" });
  const doomed = await makeTask(doomedId, { subject: "Goes with the job" });

  // Everything that hangs off a task rather than off the project.
  await post(`/api/projects/tasks/${doomed.id}/comments`, {
    body: "The bricks are late",
  });
  await post(`/api/projects/tasks/${doomed.id}/watchers`, {});
  // A dependency across projects: the far end survives the delete and its
  // relation must not.
  expect(
    (
      await post(`/api/projects/tasks/${kept.id}/relations`, {
        kind: "relates",
        toTaskId: doomed.id,
      })
    ).status,
  ).toBe(201);

  const view = await json<{ view: { id: string } }>(
    await post("/api/projects/views", {
      name: "By hand",
      projectId: doomedId,
      display: "board",
      groupBy: "manual",
    }),
  );
  const share = await json<{ share: { id: string; token: string } }>(
    await post(`/api/projects/${doomedId}/share`, {}),
  );

  expect(
    (await req(`/api/projects/${doomedId}`, { method: "DELETE" })).status,
  ).toBe(200);

  const left = async (rows: Promise<unknown[]>) => (await rows).length;
  expect(
    await left(
      db
        .select({ id: taskActivity.id })
        .from(taskActivity)
        .where(eq(taskActivity.taskId, doomed.id)),
    ),
  ).toBe(0);
  expect(
    await left(
      db
        .select({ id: taskWatcher.id })
        .from(taskWatcher)
        .where(eq(taskWatcher.taskId, doomed.id)),
    ),
  ).toBe(0);
  expect(
    await left(
      db
        .select({ id: taskRelation.id })
        .from(taskRelation)
        .where(eq(taskRelation.toTaskId, doomed.id)),
    ),
  ).toBe(0);
  expect(
    await left(
      db
        .select({ id: boardColumn.id })
        .from(boardColumn)
        .where(eq(boardColumn.viewId, view.view.id)),
    ),
  ).toBe(0);

  // The link stops being a live link with no job behind it.
  const [revoked] = await db
    .select({ revokedAt: projectShare.revokedAt })
    .from(projectShare)
    .where(eq(projectShare.id, share.share.id));
  expect(revoked?.revokedAt).not.toBeNull();

  // And the task in the other job is untouched.
  const { tasks } = await json<{ tasks: { id: string }[] }>(
    await req(`/api/projects/${keptId}/tasks`),
  );
  expect(tasks.map((t) => t.id)).toContain(kept.id);
});

/**
 * A rename that renames nothing answered with a 500.
 *
 * The board column patch has no `updatedAt` to fall back on, so a body with
 * nothing it recognised left Drizzle with no values to set and the request
 * came back as a server error — from an action that was merely pointless. The
 * schedules route next door guards exactly this.
 */
test("changing a board column to nothing is refused, not a server error", async () => {
  const { statuses } = await makeProject(
    `EP${suffix.slice(0, 3)}`.toUpperCase(),
  );
  const first = statuses[0];
  expect(first).toBeDefined();

  const res = await req(`/api/projects/statuses/${first?.id}`, {
    method: "PATCH",
    body: JSON.stringify({ nothingWeKnowAbout: true }),
  });
  expect(res.status).toBe(400);
});

/**
 * A board's columns are the order a business works in, and a new one landing
 * on top of the first is not something anybody would notice from the screen.
 *
 * Both sides used to answer "where does this go?" with 0. The board sent
 * `statuses.length ?? 0`, so a caller that had not read the columns — the read
 * failed, or had not come back — sent 0 for a board that already had a column
 * there; the server defaulted to 0 as well, so the two agreed on the wrong
 * answer and nothing anywhere said so.
 */
test("a column with no position asked for goes on the end, not on top", async () => {
  const { id, statuses } = await makeProject("POS");
  const last = Math.max(...statuses.map((s) => s.position));

  // The board no longer sends one at all.
  const made = await json<{ status: { position: number } }>(
    await post(`/api/projects/${id}/statuses`, { label: "Waiting on client" }),
  );
  expect(made.status.position).toBe(last + 1);

  // Asked for explicitly, it is still honoured — which is what the board's
  // ↑/↓ depend on.
  const placed = await json<{ status: { position: number } }>(
    await post(`/api/projects/${id}/statuses`, {
      label: "Blocked",
      position: 1,
    }),
  );
  expect(placed.status.position).toBe(1);
});

/**
 * Two columns swapping places, which is what the board's ↑ and ↓ do.
 *
 * A swap rather than a renumber, so the two rows that change are the two the
 * person can see moving. The route has always accepted `position` and until
 * now nothing sent one, so the order a business arranges its work in was
 * whatever the project was seeded with, for ever.
 */
test("two columns swap places and the list comes back in the new order", async () => {
  const { id } = await makeProject("SWP");
  const before = await json<{
    statuses: { id: string; label: string; position: number }[];
  }>(await req(`/api/projects/${id}/statuses`));
  expect(before.statuses.length).toBeGreaterThan(1);
  const [first, second] = before.statuses;
  if (!first || !second) throw new Error("a board starts with columns");

  await patch(`/api/projects/statuses/${first.id}`, {
    position: second.position,
  });
  await patch(`/api/projects/statuses/${second.id}`, {
    position: first.position,
  });

  const after = await json<{ statuses: { id: string; label: string }[] }>(
    await req(`/api/projects/${id}/statuses`),
  );
  // The route orders by position, so the swap is visible in the list itself.
  expect(after.statuses[0]?.id).toBe(second.id);
  expect(after.statuses[1]?.id).toBe(first.id);
  // And nothing else moved.
  expect(after.statuses.length).toBe(before.statuses.length);
});

/**
 * A date the query string cannot mean is refused, not crashed on.
 *
 * `spentOn` is a `date` column and both listing routes passed the raw query
 * value into the comparison, so `?from=last-tuesday` reached Postgres, which
 * threw `22007` and came back as a 500 and "something went wrong". Nine of
 * them across the two routes, on every combination of parameters.
 *
 * Found on 8 October, the first time any probe could reach this module: the
 * testing licence carried Shop and POS and nothing else, so `pro-projects`
 * answered 404 before a handler ran and the probe's zero meant nothing. The
 * licence is the fix for that, and this is the fix for what it found.
 *
 * The 30th of February is the second case and the one a calendar control can
 * actually produce: a day that parses as a string and never existed.
 */
test("a date that is not one is a 400, on both time listings", async () => {
  for (const path of ["/api/projects/time", "/api/projects/time/mine"]) {
    const junk = await req(`${path}?from=last-tuesday`);
    expect(junk.status).toBe(400);
    expect(((await junk.json()) as { error: string }).error).toContain(
      "last-tuesday",
    );

    const never = await req(`${path}?from=2026-02-30`);
    expect(never.status).toBe(400);

    // And a real one still answers, so the refusal is about the value and not
    // about the parameter being there at all.
    const real = await req(`${path}?from=2026-01-01&to=2026-12-31`);
    expect(real.status).toBe(200);
  }
});

/**
 * A customer that is not an id is refused, not read as "no customer". An edit
 * sending `{}` for the contact took the project's customer away and said 200.
 */
test("a project refuses a customer, company or class that is not an id", async () => {
  const p = await makeProject(`SHP${suffix.slice(0, 4).toUpperCase()}`);
  for (const body of [
    { contactId: {} },
    { companyId: ["x"] },
    { classId: [] },
  ]) {
    const res = await patch(`/api/projects/${p.id}`, body);
    expect([Object.keys(body)[0], res.status]).toEqual([
      Object.keys(body)[0],
      400,
    ]);
  }
  const made = await post("/api/projects", {
    name: `Shape ${suffix}`,
    key: `SHQ${suffix.slice(0, 4).toUpperCase()}`,
    contactId: ["500"],
  });
  expect(made.status).toBe(400);
});

/**
 * A field the read carries and no write takes, refused by name.
 *
 * A live probe sent a project `companyName` and `contactName` as an edit: 200,
 * and nothing moved, because both are looked up from the CRM on the read.
 * Every refusal names the field and the one that does the job, and the write
 * it came with does not half-happen.
 */
test("a project's customer names are refused by name, pointing at the ids", async () => {
  const p = await makeProject(`RON${suffix.slice(0, 4).toUpperCase()}`);
  for (const [field, instead] of [
    ["companyName", "companyId"],
    ["contactName", "contactId"],
    ["archivedAt", "archived"],
    ["customValues", "customValues"],
  ] as const) {
    const res = await patch(`/api/projects/${p.id}`, {
      name: `Renamed ${suffix}`,
      [field]: field === "customValues" ? { colour: "red" } : "Someone Else",
    });
    expect([field, res.status]).toEqual([field, 400]);
    const { error } = await json<{ error: string }>(res);
    expect(error).toContain(field);
    expect(error).toContain(instead);
  }
  const { project: after } = await json<{ project: { name: string } }>(
    await req(`/api/projects/${p.id}`),
  );
  expect(after.name).toBe(`Job RON${suffix.slice(0, 4).toUpperCase()}`);

  const made = await post("/api/projects", {
    name: `Named ${suffix}`,
    key: `ROM${suffix.slice(0, 4).toUpperCase()}`,
    companyName: "Acme",
  });
  expect(made.status).toBe(400);
});

test("a task's worked-out fields are refused by name, on a create and an edit", async () => {
  const p = await makeProject(`ROT${suffix.slice(0, 4).toUpperCase()}`);
  const t = await makeTask(p.id, { startsOn: "2026-10-05", durationDays: 2 });
  for (const [field, value] of [
    ["endsOn", "2026-10-30"],
    ["position", 9],
    ["type", "milestone"],
    ["projectId", crypto.randomUUID()],
    ["number", 99],
    ["closedAt", "2026-10-06T00:00:00Z"],
  ] as const) {
    const res = await patch(`/api/projects/tasks/${t.id}`, {
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const ended = await post(`/api/projects/${p.id}/tasks`, {
    subject: "Ends by itself",
    endsOn: "2026-10-30",
  });
  expect(ended.status).toBe(400);
});

test("progress is set on a task when it is made, and refused on a parent", async () => {
  const p = await makeProject(`ROP${suffix.slice(0, 4).toUpperCase()}`);
  const parent = await makeTask(p.id, { type: "phase" });
  const made = await post(`/api/projects/${p.id}/tasks`, {
    subject: "Half done already",
    parentId: parent.id,
    percentComplete: 40,
  });
  expect(made.status).toBe(201);
  const { task: child } = await json<{
    task: { percentComplete: number };
  }>(made);
  expect(child.percentComplete).toBe(40);

  const res = await patch(`/api/projects/tasks/${parent.id}`, {
    percentComplete: 90,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain(
    "percentComplete",
  );
});

test("an hour's price and links are refused, and who and where are fixed", async () => {
  const p = await makeProject(`ROH${suffix.slice(0, 4).toUpperCase()}`);
  const logged = await post("/api/projects/time", {
    projectId: p.id,
    minutes: 60,
    spentOn: "2026-10-05",
  });
  expect(logged.status).toBe(201);
  const { entry } = await json<{ entry: { id: string } }>(logged);
  for (const [field, value] of [
    ["costCents", 1],
    ["chargeCents", 1],
    ["invoiceLineId", crypto.randomUUID()],
    ["projectId", crypto.randomUUID()],
    ["userId", "somebody"],
  ] as const) {
    const res = await patch(`/api/projects/time/${entry.id}`, {
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const priced = await post("/api/projects/time", {
    projectId: p.id,
    minutes: 60,
    spentOn: "2026-10-05",
    chargeCents: 100000,
  });
  expect(priced.status).toBe(400);
});

test("a board column stays on its own board", async () => {
  const p = await makeProject(`ROC${suffix.slice(0, 4).toUpperCase()}`);
  const other = await makeProject(`ROD${suffix.slice(0, 4).toUpperCase()}`);
  const column = p.statuses[0];
  if (!column) throw new Error("no column");
  const res = await patch(`/api/projects/statuses/${column.id}`, {
    projectId: other.id,
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("projectId");
});

test("a repeating job's rhythm can be changed after it is made", async () => {
  const p = await makeProject(`ROS${suffix.slice(0, 4).toUpperCase()}`);
  const made = await post("/api/projects/schedules", {
    templateProjectId: p.id,
    nextOn: "2026-11-02",
    everyMonths: 1,
  });
  expect(made.status).toBe(201);
  const { schedule } = await json<{ schedule: { id: string } }>(made);
  const path = `/api/projects/schedules/${schedule.id}`;

  const changed = await patch(path, { everyWeeks: 2 });
  expect(changed.status).toBe(200);
  const { schedule: after } = await json<{
    schedule: { everyMonths: number | null; everyWeeks: number | null };
  }>(changed);
  expect([after.everyMonths, after.everyWeeks]).toEqual([null, 2]);

  for (const body of [
    { everyWeeks: 2, everyMonths: 1 },
    { everyMonths: 0 },
    { templateProjectId: crypto.randomUUID() },
    { anchorDay: 3 },
  ]) {
    const res = await patch(path, body);
    expect([body, res.status]).toEqual([body, 400]);
  }
});

/**
 * A value of the wrong type is a 400 naming the field, and nothing is kept.
 *
 * These were stored as sent: `{}` as the words "[object Object]", `5` as the
 * text "5", "next week" handed to a `date` column that answered 500, and
 * "false" — which is true — archiving the job it was meant to keep.
 */
test("a project's text and days are read for what they are", async () => {
  const key = `WT${suffix.slice(0, 4).toUpperCase()}`;
  for (const [field, value] of [
    ["description", {}],
    ["statusNote", 5],
    ["startsOn", "next week"],
    ["endsOn", "2026-02-30"],
  ] as const) {
    const res = await post("/api/projects", {
      name: "Wrong types",
      key,
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const stored = await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.key, key));
  expect(stored).toEqual([]);

  const p = await makeProject(key);
  for (const [field, value] of [
    ["description", {}],
    ["statusNote", ["late"]],
    ["startsOn", "next week"],
    ["endsOn", { day: 3 }],
    ["archived", "false"],
  ] as const) {
    const res = await patch(`/api/projects/${p.id}`, { [field]: value });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const [after] = await db.select().from(project).where(eq(project.id, p.id));
  expect([
    after?.description,
    after?.statusNote,
    after?.startsOn,
    after?.endsOn,
    after?.archivedAt,
  ]).toEqual([null, null, null, null, null]);

  // And the right types still land.
  const ok = await patch(`/api/projects/${p.id}`, {
    description: "Kitchen refit",
    startsOn: "2026-11-02",
    endsOn: "2026-11-30",
  });
  expect(ok.status).toBe(200);
  const { project: saved } = await json<{
    project: { description: string; startsOn: string; endsOn: string };
  }>(ok);
  expect([saved.description, saved.startsOn, saved.endsOn]).toEqual([
    "Kitchen refit",
    "2026-11-02",
    "2026-11-30",
  ]);
});

test("an hour's length, flag, comment and day are read for what they are", async () => {
  const p = await makeProject(`WH${suffix.slice(0, 4).toUpperCase()}`);
  const good = { projectId: p.id, minutes: 60, spentOn: "2026-10-05" };
  for (const [field, value] of [
    ["minutes", []],
    ["billable", "false"],
    ["comment", {}],
    ["comment", 5],
    ["spentOn", "next week"],
  ] as const) {
    const res = await post("/api/projects/time", { ...good, [field]: value });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const none = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(eq(timeEntry.projectId, p.id));
  expect(none).toEqual([]);

  const made = await post("/api/projects/time", { ...good, comment: "Fit" });
  expect(made.status).toBe(201);
  const { entry } = await json<{ entry: { id: string } }>(made);
  for (const [field, value] of [
    ["comment", { text: "x" }],
    ["minutes", []],
    ["billable", "false"],
    ["spentOn", "next week"],
  ] as const) {
    const res = await patch(`/api/projects/time/${entry.id}`, {
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const [after] = await db
    .select()
    .from(timeEntry)
    .where(eq(timeEntry.id, entry.id));
  expect([
    after?.comment,
    after?.minutes,
    after?.billable,
    after?.spentOn,
  ]).toEqual(["Fit", 60, true, "2026-10-05"]);
});

test("a task's description and start are read for what they are", async () => {
  const p = await makeProject(`WK${suffix.slice(0, 4).toUpperCase()}`);
  for (const [field, value] of [
    ["description", {}],
    ["startsOn", "next week"],
    ["estimateMinutes", false],
  ] as const) {
    const res = await post(`/api/projects/${p.id}/tasks`, {
      subject: "Wrong types",
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const none = await db
    .select({ id: task.id })
    .from(task)
    .where(eq(task.projectId, p.id));
  expect(none).toEqual([]);
});

test("the working calendar refuses a holiday it cannot read, rather than dropping it", async () => {
  const before = await json<{ calendar: unknown }>(
    await req("/api/projects/settings/calendar"),
  );
  for (const [field, body] of [
    [
      "holidays[1]",
      { weekdays: [1, 2, 3, 4, 5], holidays: ["2026-12-25", "Christmas"] },
    ],
    ["holidays", { weekdays: [1, 2, 3, 4, 5], holidays: "2026-12-25" }],
    ["weekdays[0]", { weekdays: [[]], holidays: [] }],
    ["weekdays[1]", { weekdays: [1, 9], holidays: [] }],
  ] as const) {
    const res = await req("/api/projects/settings/calendar", {
      method: "PUT",
      body: JSON.stringify(body),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(field);
  }
  const after = await json<{ calendar: unknown }>(
    await req("/api/projects/settings/calendar"),
  );
  expect(after.calendar).toEqual(before.calendar);
});
