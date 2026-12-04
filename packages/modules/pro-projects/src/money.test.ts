import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import {
  budget,
  budgetLine,
  costEntry,
  costType,
  hourlyRate,
  project,
  projectShare,
  task,
  taskStatus,
  timeEntry,
} from "./schema";

/**
 * The half of this module an accountant would look at.
 *
 * Money in this platform is not a number on a screen: a cost recorded here is
 * a balanced journal entry or it is nothing at all. What is checked is that
 * the entry is really made, that it carries the project's accounting class so
 * the profit and loss can answer "did this job pay", and that a cost the books
 * refuse leaves no row behind pretending it was recorded.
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

const app = registerForTest(projects);

let headers: Headers;
let orgId: string;
let userId: string;

/**
 * Organisations this file makes beyond its own, so `afterAll` can take them
 * away again.
 *
 * One organisation left in the test database fails sixty-one unrelated tests
 * and the message points at whichever suite ran next, not at the one that left
 * it. A tenancy test has to create a second business to be worth anything, so
 * the list is the price of having the test at all.
 */
const extraOrgs: string[] = [];

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

async function makeProject(key: string, classId?: string) {
  const res = await post("/api/projects", {
    name: `Job ${key}`,
    key,
    ...(classId ? { classId } : {}),
  });
  expect(res.status).toBe(201);
  const { project: p } = await json<{
    project: { id: string; classId: string | null };
  }>(res);
  return p;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );

  const signUp = await signUpAsOwner({
    email: `money-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Money ${suffix}`, slug: `money-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  userId = (await auth.api.getSession({ headers }))?.user?.id ?? "";
});

afterAll(async () => {
  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };

  // The ledger first: journal lines hang off entries, not off the organization.
  await tidy(async () => {
    const entries = await db
      .select({ id: schema.journalEntries.id })
      .from(schema.journalEntries)
      .where(eq(schema.journalEntries.organizationId, orgId));
    for (const e of entries) {
      await db
        .delete(schema.journalLines)
        .where(eq(schema.journalLines.entryId, e.id));
    }
  });
  await tidy(async () => {
    const budgets = await db
      .select({ id: budget.id })
      .from(budget)
      .where(eq(budget.organizationId, orgId));
    for (const b of budgets) {
      await db.delete(budgetLine).where(eq(budgetLine.budgetId, b.id));
    }
  });
  for (const t of [
    budget,
    costEntry,
    costType,
    timeEntry,
    projectShare,
    task,
    taskStatus,
    project,
    hourlyRate,
    schema.journalEntries,
    schema.accounts,
    schema.dimensions,
    schema.securityEvents,
    schema.ledgerSettings,
  ]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );

  for (const id of extraOrgs) {
    await tidy(() =>
      db.delete(schema.member).where(eq(schema.member.organizationId, id)),
    );
    await tidy(() =>
      db.delete(schema.organizations).where(eq(schema.organizations.id, id)),
    );
  }
});

/**
 * The whole reason a project carries an accounting class.
 */
test("a cost posts a balanced entry carrying the project's class", async () => {
  // A class, made the way the accounting module makes one.
  const [klass] = await db
    .insert(schema.dimensions)
    .values({ organizationId: orgId, kind: "class", name: `Kitchen ${suffix}` })
    .returning();
  if (!klass) throw new Error("no class");

  const p = await makeProject(
    `CL${suffix.slice(0, 3)}`.toUpperCase(),
    klass.id,
  );
  expect(p.classId).toBe(klass.id);

  const { costType: type } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: "Skip hire",
      unit: "load",
      unitCostCents: 24_000,
      unitChargeCents: 30_000,
    }),
  );

  const res = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: type.id,
    spentOn: "2026-09-07",
    // Half a load, in thousandths.
    unitsMilli: 500,
  });
  expect(res.status).toBe(201);
  const { cost } = await json<{
    cost: { costCents: number; chargeCents: number; journalEntryId: string };
  }>(res);

  expect(cost.costCents).toBe(12_000);
  expect(cost.chargeCents).toBe(15_000);
  expect(cost.journalEntryId).toBeTruthy();

  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      classId: schema.journalLines.classId,
    })
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, cost.journalEntryId));

  // Balanced, or `postJournalEntry` would have thrown before we got here.
  const debits = lines.reduce((n, l) => n + (l.debitCents ?? 0), 0);
  const credits = lines.reduce((n, l) => n + (l.creditCents ?? 0), 0);
  expect(debits).toBe(12_000);
  expect(credits).toBe(12_000);

  // The expense line carries the class; the cash line deliberately does not,
  // because the business paid it, not the job.
  const expense = lines.find((l) => (l.debitCents ?? 0) > 0);
  const cash = lines.find((l) => (l.creditCents ?? 0) > 0);
  expect(expense?.classId).toBe(klass.id);
  expect(cash?.classId).toBeNull();
});

/**
 * A cost the books refuse must not leave a row behind.
 *
 * The period lock is the realistic way this happens: somebody records a skip
 * against a month the accountant has closed. The books say no, and the screen
 * has to say no too — a cost row with no entry behind it is money that shows
 * here and in no report, which looks recorded and is not.
 */
test("a job with a cost in the books is archived, not deleted", async () => {
  const p = await makeProject(`CD${suffix.slice(0, 3)}`.toUpperCase());
  const { costType: type } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: "Scaffold",
      unit: "week",
      unitCostCents: 10_000,
      unitChargeCents: 12_000,
    }),
  );
  expect(
    (
      await post("/api/projects/costs", {
        projectId: p.id,
        costTypeId: type.id,
        spentOn: "2026-09-07",
        unitsMilli: 1000,
      })
    ).status,
  ).toBe(201);

  const res = await req(`/api/projects/${p.id}`, { method: "DELETE" });
  expect(res.status).toBe(409);
  // Still there, with the cost that its journal entry is about.
  expect((await req(`/api/projects/${p.id}`)).status).toBe(200);
});

test("a cost in a closed period is refused, and nothing is written", async () => {
  const p = await makeProject(`PL${suffix.slice(0, 3)}`.toUpperCase());
  const { costType: type } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: "Scaffold",
      unit: "week",
      unitCostCents: 50_000,
      unitChargeCents: 60_000,
    }),
  );

  // Close the books through the end of September.
  await db
    .insert(schema.ledgerSettings)
    .values({
      organizationId: orgId,
      // A timestamp, not a date string: the lock is compared against instants.
      closedThrough: new Date("2026-09-30T00:00:00Z"),
    })
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: new Date("2026-09-30T00:00:00Z") },
    });

  const before = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(costEntry)
    .where(eq(costEntry.organizationId, orgId));

  const res = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: type.id,
    spentOn: "2026-09-07",
    unitsMilli: 1000,
  });
  expect(res.status).toBe(409);

  const after = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(costEntry)
    .where(eq(costEntry.organizationId, orgId));
  expect(after[0]?.n).toBe(before[0]?.n ?? 0);

  // And the refusal is still a refusal. The posting and the row are one
  // transaction now, and the catch that turns "the books said no" into a 409
  // sits outside it — inside, returning a response would look to the driver
  // like the callback succeeding, and the rollback would commit instead.
  expect(await json<{ error: string }>(res)).toHaveProperty("error");
  expect(await costEntriesFor(p.id)).toHaveLength(0);

  // Re-open, so the rest of the file is not fighting the lock.
  await db
    .update(schema.ledgerSettings)
    .set({ closedThrough: null })
    .where(eq(schema.ledgerSettings.organizationId, orgId));
});

/**
 * A budget priced last year must stay priced last year.
 */
test("a budget uses the rate in force on its own date, not today's", async () => {
  const p = await makeProject(`BD${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-10-01",
    costCents: 6000,
    chargeCents: 12000,
  });

  const res = await post(`/api/projects/${p.id}/budgets`, {
    name: "Fit-out",
    pricedOn: "2026-09-01",
    // Ten hours, in minutes.
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  expect(res.status).toBe(201);
  const { budget: made } = await json<{
    budget: { plannedLabourCents: number };
  }>(res);

  // Ten hours at September's £40, not October's £60.
  expect(made.plannedLabourCents).toBe(40_000);
});

/**
 * A units line is a count in thousandths, and the screen has to send it so.
 *
 * The form sent the typed count as it was, so ten units at fifty dollars was
 * priced as ten thousandths of a unit: fifty cents. This pins the contract the
 * form now honours — ten units is 10000, and two and a half is 2500.
 */
test("a units line of ten at fifty dollars budgets five hundred", async () => {
  const p = await makeProject(`BU${suffix.slice(0, 3)}`.toUpperCase());
  const made = await post("/api/projects/cost-types", {
    name: `Sheet ${suffix}`,
    unit: "each",
    unitCostCents: 5000,
    unitChargeCents: 6000,
  });
  const { costType: sheet } = await json<{ costType: { id: string } }>(made);

  const res = await post(`/api/projects/${p.id}/budgets`, {
    name: "Materials",
    pricedOn: "2026-09-01",
    lines: [
      { kind: "units", costTypeId: sheet.id, quantity: 10_000 },
      { kind: "units", costTypeId: sheet.id, quantity: 2500 },
    ],
  });
  expect(res.status).toBe(201);
  const { budget: planned } = await json<{
    budget: { plannedUnitCents: number };
  }>(res);
  expect(planned.plannedUnitCents).toBe(50_000 + 12_500);
});

/**
 * A budget typed wrong can be taken off, and the plan goes back down.
 *
 * The planned figure on a job is the sum of every budget saved against it —
 * right, because a build is budgeted in phases — and there was a route to
 * create one, a route to list them, and nothing else. One typed wrong inflated
 * the plan for ever, which makes every ratio spent on that job wrong for ever.
 *
 * Asserted through the figure rather than the row: deleting a budget and
 * leaving its lines behind would pass a test that only counted budgets.
 */
test("a budget can be taken off, and the planned figure drops with it", async () => {
  const p = await makeProject(`BX${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });

  // Ten hours, and then a hundred typed by mistake.
  const right = await post(`/api/projects/${p.id}/budgets`, {
    name: "Fit-out",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  const wrong = await post(`/api/projects/${p.id}/budgets`, {
    name: "Fit-out again",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 6000 }],
  });
  expect(wrong.status).toBe(201);
  const { budget: mistake } = await json<{ budget: { id: string } }>(wrong);
  expect(
    (await json<{ budget: { id: string } }>(right)).budget.id,
  ).toBeTruthy();

  const planned = async () => {
    const res = await req("/api/projects/money");
    const { projects } = await json<{
      projects: { id: string; plannedCents: number }[];
    }>(res);
    return projects.find((row) => row.id === p.id)?.plannedCents;
  };

  // £400 plus £4,000.
  expect(await planned()).toBe(440_000);

  const gone = await req(`/api/projects/budgets/${mistake.id}`, {
    method: "DELETE",
  });
  expect(gone.status).toBe(200);

  expect(await planned()).toBe(40_000);

  // And its lines went with it, rather than being left for nothing to read.
  const lines = await db
    .select({ id: budgetLine.id })
    .from(budgetLine)
    .where(eq(budgetLine.budgetId, mistake.id));
  expect(lines).toHaveLength(0);
});

/** And not another business's. */
test("a budget from another business cannot be taken off", async () => {
  const p = await makeProject(`BY${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  const made = await post(`/api/projects/${p.id}/budgets`, {
    name: "Mine",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  const { budget: mine } = await json<{ budget: { id: string } }>(made);

  const other = await auth.api.createOrganization({
    body: { name: `Other bx ${suffix}`, slug: `other-bx-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: other.id },
    headers,
  });

  const refused = await req(`/api/projects/budgets/${mine.id}`, {
    method: "DELETE",
  });
  expect(refused.status).toBe(404);

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Still there, rather than refused after being removed.
  const still = await db
    .select({ id: budget.id })
    .from(budget)
    .where(eq(budget.id, mine.id));
  expect(still).toHaveLength(1);

  await db
    .delete(schema.member)
    .where(eq(schema.member.organizationId, other.id));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, other.id));
});

/**
 * Going over budget says so, at the moment it happens.
 *
 * The audit's gap: a budget could be blown through with nothing asking. It is
 * told rather than asked — a business of nine buying materials it needs should
 * not be stopped by a workflow, and this module refuses a configurable
 * approval matrix for the same reason it refuses a configurable status matrix.
 * So the answer arrives with the cost that caused it, on the screen of the
 * person who recorded it, and the entry already carries who they were.
 */
test("a cost that takes a job over budget says so as it is recorded", async () => {
  const p = await makeProject(`OV${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  // Ten hours planned: £400.
  await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });

  const made = await post("/api/projects/cost-types", {
    name: `Skip hire ${suffix}`,
    unit: "each",
    unitCostCents: 30_000,
    unitChargeCents: 36_000,
  });
  const { costType: hire } = await json<{ costType: { id: string } }>(made);

  // One skip: £300 against a £400 plan. Inside it.
  const first = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: hire.id,
    unitsMilli: 1000,
    spentOn: "2026-09-02",
  });
  expect(first.status).toBe(201);
  const inside = await json<{
    budget: { plannedCents: number; actualCents: number; overByCents: number };
  }>(first);
  expect(inside.budget.plannedCents).toBe(40_000);
  expect(inside.budget.actualCents).toBe(30_000);
  expect(inside.budget.overByCents).toBe(0);

  // A second: £600 against £400.
  const second = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: hire.id,
    unitsMilli: 1000,
    spentOn: "2026-09-03",
  });
  const over = await json<{ budget: { overByCents: number } }>(second);
  expect(over.budget.overByCents).toBe(20_000);
});

/**
 * And a job nobody budgeted is not a job that has overspent.
 *
 * Treating "no budget" as "over by everything" would put a warning on every
 * job in a business that does not budget, which is most of them.
 */
test("a job with no budget is never over", async () => {
  const p = await makeProject(`UB${suffix.slice(0, 3)}`.toUpperCase());
  const made = await post("/api/projects/cost-types", {
    name: `Hire ${suffix}`,
    unit: "each",
    unitCostCents: 50_000,
    unitChargeCents: 60_000,
  });
  const { costType: hire } = await json<{ costType: { id: string } }>(made);

  const res = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: hire.id,
    unitsMilli: 1000,
    spentOn: "2026-09-02",
  });
  const { budget: position } = await json<{
    budget: { plannedCents: number; actualCents: number; overByCents: number };
  }>(res);
  expect(position.plannedCents).toBe(0);
  expect(position.actualCents).toBe(50_000);
  expect(position.overByCents).toBe(0);
});

/** Hours spend a budget as surely as materials do. */
test("logging time reports the job's position too", async () => {
  const p = await makeProject(`TH${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 60 }],
  });

  // One hour planned at £40; eight hours logged.
  const res = await post("/api/projects/time", {
    projectId: p.id,
    spentOn: "2026-09-02",
    minutes: 480,
  });
  expect(res.status).toBe(201);
  const { budget: position } = await json<{
    budget: { plannedCents: number; actualCents: number; overByCents: number };
  }>(res);
  expect(position.plannedCents).toBe(4_000);
  expect(position.actualCents).toBe(32_000);
  expect(position.overByCents).toBe(28_000);
});

test("planned against actual, and the ratio spent", async () => {
  const p = await makeProject(`RS${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });

  // Four hours actually worked: £160 of a £400 plan.
  await post("/api/projects/time", {
    projectId: p.id,
    spentOn: "2026-09-07",
    minutes: 240,
  });

  const body = await json<{
    planned: { totalCents: number };
    actual: { totalCents: number };
    ratioSpent: number | null;
  }>(await req(`/api/projects/${p.id}/budgets`));

  expect(body.planned.totalCents).toBe(40_000);
  expect(body.actual.totalCents).toBe(16_000);
  expect(body.ratioSpent).toBe(40);
});

/**
 * A job with no budget is not a job that is nought per cent through one.
 */
test("no budget means no ratio, rather than a bar drawn at zero", async () => {
  const p = await makeProject(`NB${suffix.slice(0, 3)}`.toUpperCase());
  const body = await json<{ ratioSpent: number | null }>(
    await req(`/api/projects/${p.id}/budgets`),
  );
  expect(body.ratioSpent).toBeNull();
});

test("the money list answers for every job in one request", async () => {
  const body = await json<{
    projects: { key: string; labourCents: number; plannedCents: number }[];
  }>(await req("/api/projects/money"));

  // Every project this file made, with figures attached.
  expect(body.projects.length).toBeGreaterThan(0);
  const rs = body.projects.find((r) => r.key.startsWith("RS"));
  expect(rs?.labourCents).toBe(16_000);
  expect(rs?.plannedCents).toBe(40_000);
});

/**
 * And the job list says the same thing, to whoever is watching the money.
 *
 * The warning above reaches one person: whoever recorded the cost, at the
 * moment they recorded it. In a firm of nine that is the person on site, and it
 * is rarely the person watching the money — so the figure that most wants an
 * audience had a single viewer, in passing. The list is where somebody looks
 * on purpose.
 *
 * What this asserts is not "the column renders". It is that the list and the
 * warning are **the same number**, taken from the list route and from the
 * response to the cost that caused it. They come from one function asked two
 * ways, and this fails if a second definition is ever written beside it —
 * which is the specific way a list comes to disagree with the job it links to.
 */
test("the job list carries the same over-budget figure the recorder was shown", async () => {
  const p = await makeProject(`LS${suffix.slice(0, 3)}`.toUpperCase());
  await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });

  const made = await post("/api/projects/cost-types", {
    name: `Scaffold ${suffix}`,
    unit: "week",
    unitCostCents: 55_000,
    unitChargeCents: 66_000,
  });
  const { costType: scaffold } = await json<{ costType: { id: string } }>(made);

  const spend = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: scaffold.id,
    unitsMilli: 1000,
    spentOn: "2026-09-04",
  });
  const told = await json<{
    budget: { plannedCents: number; actualCents: number; overByCents: number };
  }>(spend);
  expect(told.budget.overByCents).toBeGreaterThan(0);

  const list = await json<{
    projects: {
      id: string;
      money?: {
        plannedCents: number;
        actualCents: number;
        overByCents: number;
      };
    }[];
  }>(await req("/api/projects"));

  const listed = list.projects.find((row) => row.id === p.id);
  expect(listed?.money).toEqual(told.budget);
});

/**
 * A job nobody budgeted must not be flagged on the list either.
 *
 * The same rule the recorder's warning follows. Treating "no budget" as "over
 * by everything" would light up every job in a business that does not budget,
 * and a list where everything is flagged flags nothing.
 */
test("a job with no budget is priced, not flagged", async () => {
  const p = await makeProject(`NF${suffix.slice(0, 3)}`.toUpperCase());
  const list = await json<{
    projects: {
      id: string;
      money?: {
        plannedCents: number;
        actualCents: number;
        overByCents: number;
      };
    }[];
  }>(await req("/api/projects"));
  const listed = list.projects.find((row) => row.id === p.id);
  expect(listed?.money).toEqual({
    plannedCents: 0,
    actualCents: 0,
    overByCents: 0,
  });
});

/**
 * Correcting a budget is one action, and leaves one budget.
 *
 * A job's planned figure is the sum of every budget on it, so a correction that
 * saved the replacement without removing the original would double the plan —
 * silently, and in the direction that makes a job look affordable when it is
 * not. That is the failure this asserts against, not the status code.
 *
 * The replacement gets a new id on purpose. Repricing in place would be a
 * different budget wearing the same id, and a ratio a report showed last week
 * would change with nothing recording that it had.
 */
test("correcting a budget replaces it rather than adding to it", async () => {
  const p = await makeProject(`CR${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });

  // Ten hours planned: £400.
  const first = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  expect(first.status).toBe(201);
  const { budget: original } = await json<{ budget: { id: string } }>(first);

  // Meant to be twenty: £800.
  const fixed = await post(`/api/projects/budgets/${original.id}/replace`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 1200 }],
  });
  expect(fixed.status).toBe(200);
  const after = await json<{ budget: { id: string }; replaced: string }>(fixed);
  expect(after.replaced).toBe(original.id);
  expect(after.budget.id).not.toBe(original.id);

  const list = await json<{
    budgets: { id: string; lines: unknown[] }[];
    planned: { totalCents: number };
  }>(await req(`/api/projects/${p.id}/budgets`));

  // One budget, not two, and the plan is the corrected figure — not the sum.
  expect(list.budgets).toHaveLength(1);
  expect(list.budgets[0]?.id).toBe(after.budget.id);
  expect(list.planned.totalCents).toBe(80_000);
  // And the lines came back with it, which is what a correction is pre-filled
  // from; without them the next correction retypes from memory.
  expect(list.budgets[0]?.lines).toHaveLength(1);
});

/**
 * A correction pressed twice at once still leaves one budget.
 *
 * Both presses found the original before either wrote, both saved a
 * replacement and both erased the one original, so the job had two budgets
 * and its plan doubled. The second now waits on the first and is refused.
 */
test("a correction pressed twice at once leaves one budget", async () => {
  const p = await makeProject(`CT${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 4000,
    chargeCents: 9000,
  });
  const first = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  const { budget: original } = await json<{ budget: { id: string } }>(first);

  const presses = await Promise.all(
    Array.from({ length: 2 }, () =>
      post(`/api/projects/budgets/${original.id}/replace`, {
        name: "Plan",
        pricedOn: "2026-09-01",
        lines: [{ kind: "labour", userId, quantity: 1200 }],
      }),
    ),
  );
  expect(presses.map((r) => r.status).sort()).toEqual([200, 409]);

  const list = await json<{
    budgets: unknown[];
    planned: { totalCents: number };
  }>(await req(`/api/projects/${p.id}/budgets`));
  expect(list.budgets).toHaveLength(1);
  expect(list.planned.totalCents).toBe(80_000);
});

/**
 * A budget id from another business cannot be corrected through this route.
 *
 * The org scope is checked before anything is written, so this must be a 404
 * and must leave the other business's budget exactly where it was — a replace
 * that half-ran would delete somebody else's plan.
 */
test("another organisation's budget cannot be corrected", async () => {
  const p = await makeProject(`XO${suffix.slice(0, 3)}`.toUpperCase());
  const mine = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });
  const { budget: b } = await json<{ budget: { id: string } }>(mine);

  const them = `xorg-${crypto.randomUUID().slice(0, 8)}`;
  const signUp = await signUpAsOwner({
    email: `${them}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Someone else",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const theirs = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: them, slug: them },
    headers: theirs,
  });
  if (!org) throw new Error("could not create organization");
  extraOrgs.push(org.id);
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: theirs,
  });

  const refused = await app.request(
    `http://localhost/api/projects/budgets/${b.id}/replace`,
    {
      method: "POST",
      headers: theirs,
      body: JSON.stringify({
        name: "Theirs",
        pricedOn: "2026-09-01",
        lines: [{ kind: "labour", userId, quantity: 60 }],
      }),
    },
  );
  expect(refused.status).toBe(404);

  const still = await json<{ budgets: { id: string }[] }>(
    await req(`/api/projects/${p.id}/budgets`),
  );
  expect(still.budgets.map((x) => x.id)).toContain(b.id);
});

test("a cost type can never post to another organization's account", async () => {
  // The cost type's account is where recorded costs land in the books; an
  // unverified id would post this business's spending into a stranger's
  // chart.
  const [theirAccount] = await db
    .insert(schema.accounts)
    .values({
      organizationId: intruderTarget,
      code: "6100",
      name: "Their Rent",
      type: "expense",
    })
    .returning();
  if (!theirAccount) throw new Error("could not create the foreign account");

  const res = await post("/api/projects/cost-types", {
    name: `Poisoned ${suffix}`,
    unit: "each",
    unitCostCents: 1_000,
    unitChargeCents: 1_200,
    accountId: theirAccount.id,
  });
  expect(res.status).toBe(404);

  await db
    .delete(schema.accounts)
    .where(eq(schema.accounts.id, theirAccount.id));
});

/**
 * The link made to show the money showed no money.
 *
 * `showMoney` has been on the table since it was written, is set by a button
 * that says "Make one that shows the money", and was read by nothing at all —
 * so both buttons made the same page. A business that pressed the second one
 * believed its customer could see what had been spent against the agreed
 * figure, and the customer saw dates.
 *
 * Both halves are asserted, because the default mattering is the reason the
 * flag exists: a customer seeing a job's costs by accident is the conversation
 * this is meant to avoid.
 */
test("a share link made to show the money shows it, and an ordinary one does not", async () => {
  const p = await makeProject(`SH${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2026-01-01",
    costCents: 5_000,
    chargeCents: 9_000,
  });
  await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2026-09-01",
    lines: [{ kind: "labour", userId, quantity: 600 }],
  });

  const { costType: skip } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: `Skip ${suffix}`,
      unit: "load",
      unitCostCents: 12_345,
      unitChargeCents: 15_000,
    }),
  );
  await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: skip.id,
    unitsMilli: 1_000,
    spentOn: "2026-09-04",
  });

  const quiet = await json<{ share: { token: string } }>(
    await post(`/api/projects/${p.id}/share`, {}),
  );
  const quietPage = await (await req(`/p/${quiet.share.token}`)).text();
  expect(quietPage).not.toContain("Spent so far");
  expect(quietPage).not.toContain("123.45");

  const open = await json<{ share: { token: string } }>(
    await post(`/api/projects/${p.id}/share`, { showMoney: true }),
  );
  const openPage = await (await req(`/p/${open.share.token}`)).text();
  expect(openPage).toContain("Spent so far");
  // The figure the job list and the over-budget warning use, not a second one.
  expect(openPage).toContain("123.45");
});

/**
 * A business that succeeds must not stop working.
 *
 * Every one of these totals was `sum(...)::int`, and a 32-bit integer runs
 * out at 2,147,483,647 cents — **$21,474,836.47**. The ceiling is not annual
 * turnover but lifetime billing, because the figure at the top of a list sums
 * every row the filter matches, and past it Postgres does not round or
 * truncate: it raises `integer out of range` and the screen answers 500, for
 * ever, with no warning and no way back. The more successful the customer,
 * the more certain it is.
 *
 * `::bigint` moves the ceiling past any money that exists. But a 64-bit value
 * arrives from the driver as a string, and `"2147483648" + 100` is
 * `"2147483648100"` — the same bug in better disguise, and silent. So this
 * asserts the figure is *right*, not merely that nothing threw: every other
 * test in this file uses numbers small enough that both bugs hide.
 */
test("a job past twenty-one million reports the figure, not a 500", async () => {
  const p = await makeProject(`BG${suffix.slice(0, 3)}`.toUpperCase());

  // Three hours, each charged at more than a quarter of the old ceiling.
  // 3 x 800,000,000 = 2,400,000,000 cents = $24,000,000 — past it, and a
  // figure with every digit worth checking.
  const each = 800_000_000;
  await db.insert(timeEntry).values(
    [1, 2, 3].map((n) => ({
      organizationId: orgId,
      projectId: p.id,
      userId,
      spentOn: `2026-09-0${n}`,
      minutes: 60,
      billable: true,
      costCents: each,
      chargeCents: each,
    })),
  );

  const money = await json<{
    projects: { key: string; labourCents: number }[];
  }>(await req("/api/projects/money"));
  const row = money.projects.find((r) => r.key.startsWith("BG"));
  expect(row?.labourCents).toBe(each * 3);

  const billable = await json<{
    lines: { chargeCents: number }[];
    totalCents: number;
  }>(await req(`/api/projects/${p.id}/billable`));
  expect(billable.totalCents).toBe(each * 3);

  // The single job's own totals, which carry the filtered sum — the shape
  // most likely to be widened in the cast and then read back as a string.
  const one = await json<{
    totals: { labourCostCents: number; unbilledCents: number };
  }>(await req(`/api/projects/${p.id}`));
  expect(one.totals.labourCostCents).toBe(each * 3);
  expect(one.totals.unbilledCents).toBe(each * 3);
});

/** The cost rows a job has, so a test can say there are none. */
async function costEntriesFor(projectId: string) {
  return db
    .select({ id: costEntry.id })
    .from(costEntry)
    .where(
      and(
        eq(costEntry.organizationId, orgId),
        eq(costEntry.projectId, projectId),
      ),
    );
}

/** The entries this module posted for one job. */
async function entriesFor(projectId: string) {
  return db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `project-cost:${projectId}`),
      ),
    );
}

/**
 * The other direction, and the one that had no test.
 *
 * The books were asked first and the row written second, which is the
 * survivable order for a refusal — but they were two commits. A posting the
 * ledger accepted, followed by a row that could not be written, left an
 * expense in the profit and loss with nothing on this screen behind it and no
 * way to reach it from here: money the business is told it spent, on a job
 * that has never heard of it.
 *
 * The failure was real rather than injected: `costCents` here is
 * 2,000,000,000, inside a 32-bit column, and `chargeCents` twice that, which
 * the row cannot hold. Since 13 October both are checked against the column
 * before the books are asked, so this is now refused with a 400 naming the
 * field, and nothing is posted or written either way.
 */
test("a cost the books accepted but the row cannot hold leaves no entry", async () => {
  const p = await makeProject(`TX${suffix.slice(0, 3)}`.toUpperCase());
  const { costType: type } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: `Overflow ${suffix}`,
      unit: "each",
      unitCostCents: 1_000,
      unitChargeCents: 2_000,
    }),
  );

  const res = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: type.id,
    unitsMilli: 2_000_000_000,
    spentOn: "2026-09-09",
  });
  expect(res.status).toBe(400);

  // Nothing on the screen...
  expect(await costEntriesFor(p.id)).toHaveLength(0);
  // ...and nothing in the books. This is the assertion that fails if the two
  // are ever separate commits again.
  expect(await entriesFor(p.id)).toHaveLength(0);
});

/**
 * A day that is not a day.
 *
 * `2026-02-30` has the shape of a date and is not one. `new Date` rolls it on
 * to 2 March rather than refusing it, so the entry posted into the wrong month
 * and the `date` column then refused the row — a 500 on something somebody
 * typed, and before these were one transaction, an entry left behind in March
 * for a cost that was never recorded.
 */
test("a date that is not a real day is refused, and nothing is posted", async () => {
  const p = await makeProject(`ND${suffix.slice(0, 3)}`.toUpperCase());
  const { costType: type } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: `Sand ${suffix}`,
      unit: "load",
      unitCostCents: 5_000,
      unitChargeCents: 6_000,
    }),
  );

  const res = await post("/api/projects/costs", {
    projectId: p.id,
    costTypeId: type.id,
    unitsMilli: 1_000,
    spentOn: "2026-02-30",
  });
  expect(res.status).toBe(400);

  expect(await costEntriesFor(p.id)).toHaveLength(0);
  expect(await entriesFor(p.id)).toHaveLength(0);
});

/**
 * Eleven minutes at 13.50 an hour is 247.5 cents, which rounds to 248.
 *
 * Priced as 13.50 times 11/60, the fraction is not exact in floating point and
 * the product falls just short of the half, so the hour cost and billed a cent
 * less than the budget priced the same eleven minutes at.
 */
test("eleven minutes at 13.50 is priced at 248 cents, the same as a budget", async () => {
  const p = await makeProject(`EM${suffix.slice(0, 3)}`.toUpperCase());
  await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2027-03-01",
    costCents: 1350,
    chargeCents: 1350,
  });
  const res = await post("/api/projects/time", {
    projectId: p.id,
    spentOn: "2027-03-02",
    minutes: 11,
  });
  expect(res.status).toBe(201);
  const [row] = await db
    .select({
      costCents: timeEntry.costCents,
      chargeCents: timeEntry.chargeCents,
    })
    .from(timeEntry)
    .where(
      and(eq(timeEntry.organizationId, orgId), eq(timeEntry.projectId, p.id)),
    );
  expect(row).toEqual({ costCents: 248, chargeCents: 248 });
});

/**
 * A plan in two halves, each of which fits and which together do not.
 *
 * Planned is labour plus units, and the two were added inside the database as
 * 32-bit integers before the sum widened them. Fifteen million of labour and
 * ten million of materials is a single row the table holds happily, and adding
 * its two columns overflowed — so the job list and the money report both
 * answered 500 for every job in the business, not just this one.
 */
test("a job planned in two halves past twenty-one million is still listed", async () => {
  const p = await makeProject(`ZP${suffix.slice(0, 3)}`.toUpperCase());
  await db.insert(budget).values({
    organizationId: orgId,
    projectId: p.id,
    name: "Tower",
    pricedOn: "2026-09-01",
    plannedLabourCents: 1_500_000_000,
    plannedUnitCents: 1_000_000_000,
  });

  const report = await req("/api/projects/money");
  expect(report.status).toBe(200);
  const { projects: rows } = await json<{
    projects: { id: string; plannedCents: number }[];
  }>(report);
  expect(rows.find((r) => r.id === p.id)?.plannedCents).toBe(2_500_000_000);

  const list = await req("/api/projects");
  expect(list.status).toBe(200);
  const listed = (
    await json<{
      projects: { id: string; money?: { plannedCents: number } }[];
    }>(list)
  ).projects.find((r) => r.id === p.id);
  expect(listed?.money?.plannedCents).toBe(2_500_000_000);
});

/**
 * Figures too big for the record they go in, refused by name.
 *
 * Every one of these reached the insert, where the database said "integer out
 * of range" and the person typing was told something had gone wrong. A rate
 * with three zeros too many is their mistake to correct, and they can only
 * correct it if they are told which field it was.
 */
test("a rate or a unit price no record can hold is refused by name", async () => {
  const rate = await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2099-01-01",
    costCents: 3_000_000_000,
    chargeCents: 3_000_000_000,
  });
  expect(rate.status).toBe(400);
  expect((await json<{ error: string }>(rate)).error).toContain("costCents");

  const type = await post("/api/projects/cost-types", {
    name: `Crane ${suffix}`,
    unit: "day",
    unitCostCents: 3_000_000_000,
  });
  expect(type.status).toBe(400);
  expect((await json<{ error: string }>(type)).error).toContain(
    "unitCostCents",
  );
});

test("hours worth more than a record holds are refused, not a 500", async () => {
  const p = await makeProject(`ZT${suffix.slice(0, 3)}`.toUpperCase());
  // A rate that fits, and two hours of it that do not.
  const rate = await post("/api/projects/settings/rates", {
    userId,
    validFrom: "2099-01-01",
    costCents: 2_000_000_000,
    chargeCents: 2_000_000_000,
  });
  expect(rate.status).toBe(201);

  const logged = await post("/api/projects/time", {
    projectId: p.id,
    spentOn: "2099-01-02",
    minutes: 120,
  });
  expect(logged.status).toBe(400);

  const planned = await post(`/api/projects/${p.id}/budgets`, {
    name: "Plan",
    pricedOn: "2099-01-02",
    lines: [{ kind: "labour", userId, quantity: 120 }],
  });
  expect(planned.status).toBe(400);
  expect((await json<{ error: string }>(planned)).error).toContain(
    "lines[0].quantity",
  );
});

test("a budget whose lines fit and whose total does not is refused", async () => {
  const p = await makeProject(`ZB${suffix.slice(0, 3)}`.toUpperCase());
  const { costType: steel } = await json<{ costType: { id: string } }>(
    await post("/api/projects/cost-types", {
      name: `Steel ${suffix}`,
      unit: "tonne",
      unitCostCents: 1_000_000,
    }),
  );

  // 1,500 tonnes at $10,000 is fifteen million; twice is thirty.
  const line = { kind: "units", costTypeId: steel.id, quantity: 1_500_000 };
  const res = await post(`/api/projects/${p.id}/budgets`, {
    name: "Frame",
    pricedOn: "2026-09-01",
    lines: [line, line],
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toContain("lines");
  const saved = await db
    .select({ id: budget.id })
    .from(budget)
    .where(and(eq(budget.organizationId, orgId), eq(budget.projectId, p.id)));
  expect(saved).toHaveLength(0);
});
