import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import projects from "./index";
import { readKey } from "./projects";
import { nextRun, runDueSchedules, runKey } from "./recurring";
import { project, projectSchedule, task, taskStatus } from "./schema";

/**
 * A job that comes round again.
 *
 * The arithmetic is tested on its own because it is the part that goes wrong
 * quietly: a monthly visit set up on the 31st drifting into the wrong month is
 * the kind of bug somebody notices in November.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(projects);

let headers: Headers;
let orgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

async function makeProject(key: string, startsOn?: string) {
  const res = await post("/api/projects", {
    name: `Job ${key}`,
    key,
    ...(startsOn ? { startsOn } : {}),
  });
  expect(res.status).toBe(201);
  return (await json<{ project: { id: string } }>(res)).project;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_projects",
  );
  const signUp = await signUpAsOwner({
    email: `recur-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Recur ${suffix}`, slug: `recur-${suffix}` },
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
  for (const t of [projectSchedule, task, taskStatus, project]) {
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
 * The arithmetic, which is where a schedule goes wrong without anybody seeing.
 */
test("a month on from the 31st is the end of the next month, not the 3rd", () => {
  // `setUTCMonth` rolls forward: 31 January plus one month is 3 March, and a
  // schedule that did that would walk itself into the wrong month by autumn.
  expect(nextRun("2026-01-31", { months: 1 })).toBe("2026-02-28");
  expect(nextRun("2026-03-31", { months: 1 })).toBe("2026-04-30");
  // A leap year still has a 29th.
  expect(nextRun("2028-01-31", { months: 1 })).toBe("2028-02-29");
  // And an ordinary date is ordinary.
  expect(nextRun("2026-09-08", { months: 1 })).toBe("2026-10-08");
  expect(nextRun("2026-09-08", { months: 3 })).toBe("2026-12-08");
  expect(nextRun("2026-09-08", { weeks: 2 })).toBe("2026-09-22");
});

test("a monthly job from the 31st comes back to the 31st after February", () => {
  // The day comes from where it started, not from the last run: from the
  // last run, the 28th of February made March the 28th, and every month after.
  const every = { months: 1 };
  const anchor = "2026-01-31";
  const runs = [anchor];
  for (let i = 0; i < 3; i++) {
    runs.push(nextRun(runs.at(-1) as string, every, anchor));
  }
  expect(runs).toEqual([
    "2026-01-31",
    "2026-02-28",
    "2026-03-31",
    "2026-04-30",
  ]);
  // A year on, and either side of a leap day.
  expect(nextRun("2027-12-31", every, anchor)).toBe("2028-01-31");
  expect(nextRun("2028-01-31", every, anchor)).toBe("2028-02-29");
  expect(nextRun("2026-04-30", { months: 3 }, anchor)).toBe("2026-07-31");
});

test("a due schedule makes the job, and moves itself on", async () => {
  const source = await makeProject(
    `RC${suffix.slice(0, 3)}`.toUpperCase(),
    "2026-09-01",
  );
  await post(`/api/projects/${source.id}/tasks`, {
    subject: "Service the plant",
    startsOn: "2026-09-01",
    durationDays: 2,
  });

  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-09-08",
  });
  expect(made.status).toBe(201);

  const run = await runDueSchedules("2026-09-08");
  expect(run.made).toBeGreaterThanOrEqual(1);

  const { schedules } = await json<{
    schedules: { schedule: { nextOn: string; lastRunOn: string | null } }[];
  }>(await req("/api/projects/schedules"));
  expect(schedules[0]?.schedule.lastRunOn).toBe("2026-09-08");
  expect(schedules[0]?.schedule.nextOn).toBe("2026-10-08");

  // The copy exists, is dated from the run and carries the plan.
  const { projects: all } = await json<{
    projects: { id: string; name: string; startsOn: string | null }[];
  }>(await req("/api/projects"));
  const copy = all.find((p) => p.name.endsWith("2026-09-08"));
  expect(copy?.startsOn).toBe("2026-09-08");

  const { tasks } = await json<{ tasks: { subject: string }[] }>(
    await req(`/api/projects/${copy?.id}/tasks`),
  );
  expect(tasks.map((t) => t.subject)).toEqual(["Service the plant"]);
});

/**
 * An instance that was off does not owe less.
 *
 * A schedule two runs behind produces both, because `nextOn` advances one step
 * at a time from where it was rather than being reset to today. Resetting is
 * the easy implementation and silently loses a month's work.
 */
test("a schedule two runs behind catches up", async () => {
  const key = `CU${suffix.slice(0, 3)}`.toUpperCase();
  const source = await makeProject(key, "2026-01-01");
  await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-01-10",
  });

  // Nobody's server was on until March.
  //
  // Asserted on this schedule's own jobs rather than on the run's total: the
  // job is global on purpose — it runs every business's schedules — so a count
  // here would depend on what every other test in this file had left behind.
  await runDueSchedules("2026-03-15");

  const { projects: all } = await json<{ projects: { name: string }[] }>(
    await req("/api/projects"),
  );
  const dates = all
    .filter((p) => p.name.startsWith(`Job ${key}`))
    .map((p) => p.name.split(" — ")[1])
    .filter(Boolean)
    .sort();
  expect(dates).toEqual(["2026-01-10", "2026-02-10", "2026-03-10"]);
});

/**
 * The 31st stays the 31st.
 *
 * The schedule keeps the day it was set for, so the nightly run is not left
 * stepping from February's 28th. Without it this read 31 Jan, 28 Feb, 28 Mar.
 */
test("a schedule on the 31st runs 31 Jan, 28 Feb, 31 Mar", async () => {
  const key = `ED${suffix.slice(0, 3)}`.toUpperCase();
  const source = await makeProject(key, "2026-01-01");
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-01-31",
  });
  expect(made.status).toBe(201);
  const { schedule } = await json<{
    schedule: { id: string; anchorDay: number | null };
  }>(made);
  expect(schedule.anchorDay).toBe(31);

  await runDueSchedules("2026-03-31", orgId);

  const { projects: all } = await json<{ projects: { name: string }[] }>(
    await req("/api/projects"),
  );
  const dates = all
    .filter((p) => p.name.startsWith(`Job ${key}`))
    .map((p) => p.name.split(" — ")[1])
    .filter(Boolean)
    .sort();
  expect(dates).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
  const [after] = await db
    .select()
    .from(projectSchedule)
    .where(eq(projectSchedule.id, schedule.id));
  expect(after?.nextOn).toBe("2026-04-30");

  // A date picked by hand moves the day with it.
  const moved = await req(`/api/projects/schedules/${schedule.id}`, {
    method: "PATCH",
    body: JSON.stringify({ nextOn: "2026-05-15" }),
  });
  expect(
    (await json<{ schedule: { anchorDay: number } }>(moved)).schedule.anchorDay,
  ).toBe(15);
});

/**
 * A schedule whose template has gone is paused, not dropped.
 */
test("a schedule whose template was deleted pauses itself", async () => {
  const source = await makeProject(`GN${suffix.slice(0, 3)}`.toUpperCase());
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyWeeks: 1,
    nextOn: "2026-09-08",
  });
  const { schedule } = await json<{ schedule: { id: string } }>(made);
  await db.delete(project).where(eq(project.id, source.id));

  // This schedule rather than the run's totals: the job is global on purpose.
  const run = await runDueSchedules("2026-09-08");
  expect(
    run.skipped.some(
      (s) => s.scheduleId === schedule.id && s.reason.includes("template"),
    ),
  ).toBe(true);

  const [row] = await db
    .select({ pausedAt: projectSchedule.pausedAt })
    .from(projectSchedule)
    .where(eq(projectSchedule.templateProjectId, source.id));
  expect(row?.pausedAt).not.toBeNull();
});

/** A paused schedule makes nothing, and keeps its place. */
test("a paused schedule is skipped entirely", async () => {
  const source = await makeProject(`PS${suffix.slice(0, 3)}`.toUpperCase());
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-09-08",
  });
  const { schedule } = await json<{ schedule: { id: string } }>(made);

  await req(`/api/projects/schedules/${schedule.id}`, {
    method: "PATCH",
    body: JSON.stringify({ paused: true }),
  });

  const before = await runDueSchedules("2026-12-01");
  const [row] = await db
    .select({ nextOn: projectSchedule.nextOn })
    .from(projectSchedule)
    .where(eq(projectSchedule.id, schedule.id));
  expect(row?.nextOn).toBe("2026-09-08");
  expect(before.skipped.some((s) => s.scheduleId === schedule.id)).toBe(false);
});

/**
 * Turned back on, it starts again from today — not from where it stopped.
 *
 * It kept its place while paused, which is right, and then on resume the
 * daily run caught up one job per missed period: a monthly visit paused in
 * March and resumed in July made March, April, May and June's jobs at once,
 * for months the business had stopped it for. Recurring invoices and bills
 * already move on to their next date on or after today.
 */
test("a schedule turned back on makes nothing for the months it was paused", async () => {
  const key = `RS${suffix.slice(0, 3)}`.toUpperCase();
  const source = await makeProject(key);
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-01-08",
  });
  const { schedule } = await json<{ schedule: { id: string } }>(made);
  const patch = (body: unknown) =>
    req(`/api/projects/schedules/${schedule.id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  await patch({ paused: true });
  expect((await patch({ paused: false })).status).toBe(200);

  const today = new Date().toISOString().slice(0, 10);
  await runDueSchedules(today, orgId);
  const copies = await db
    .select({ id: project.id })
    .from(project)
    .where(eq(project.name, `Job ${key} — 2026-01-08`));
  expect(copies).toHaveLength(0);
  const [row] = await db
    .select({ nextOn: projectSchedule.nextOn })
    .from(projectSchedule)
    .where(eq(projectSchedule.id, schedule.id));
  expect((row?.nextOn ?? "") > today).toBe(true);
});

test("a next date that cannot be read is refused, and the stored one kept", async () => {
  const source = await makeProject(`ND${suffix.slice(0, 3)}`.toUpperCase());
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-09-08",
  });
  const { schedule } = await json<{ schedule: { id: string } }>(made);

  for (const nextOn of [["2026-10-01"], {}, 20261001, "the first"]) {
    const res = await req(`/api/projects/schedules/${schedule.id}`, {
      method: "PATCH",
      body: JSON.stringify({ nextOn }),
    });
    expect(res.status).toBe(400);
  }
  const [row] = await db
    .select({ nextOn: projectSchedule.nextOn })
    .from(projectSchedule)
    .where(eq(projectSchedule.id, schedule.id));
  expect(row?.nextOn).toBe("2026-09-08");
});

/** "Every so many weeks or months" — one of them, and a real number of them. */
test("a cadence of neither, or both, is refused", async () => {
  const source = await makeProject(`CD${suffix.slice(0, 3)}`.toUpperCase());
  for (const body of [
    { everyMonths: 0 },
    { everyMonths: 1, everyWeeks: 2 },
    { everyWeeks: -1 },
    {},
  ]) {
    const res = await post("/api/projects/schedules", {
      templateProjectId: source.id,
      nextOn: "2026-09-08",
      ...body,
    });
    expect(res.status).toBe(400);
  }
});

test("the daily job makes no projects on an unentitled instance", async () => {
  // The routes go with the entitlement per request; the job has to go the
  // same way per run. The instance here still holds the Pro tier — Projects
  // is bought on its own, and a schedule that keeps stamping out projects on
  // a licence that never bought the module is the paid feature working
  // unattended.
  const jobs: { name: string; handler: () => unknown }[] = [];
  registerForTest(projects, createModuleApp(), (need) => need.tier === "pro", {
    registerJob: (job) => jobs.push(job),
  });

  const daily = jobs.find((j) => j.name === "projects-recurring");
  expect(daily).toBeDefined();

  expect(await daily?.handler()).toEqual({ skipped: "not entitled" });
});

/**
 * A template with an ordinary key produced nothing, every month, in silence.
 *
 * The key given to each run is the template's plus the date, and nothing was
 * subtracting one from the other: seven characters of stamp on top of a key
 * that may be twelve long. KITCHEN became KITCHEN-261001, `readKey` refused it
 * as too long, the failure went into a `skipped` list nothing reads, and
 * `nextOn` advanced anyway — so the schedule never retried and never ran
 * again. Every existing test here used a five-character key, which is exactly
 * the longest one that fitted.
 */
test("a schedule on a template with a seven-letter key still makes its job", async () => {
  // Seven, the length of the key in this module's own worked example.
  const key = `KITCH${suffix.slice(0, 2)}`.toUpperCase();
  const source = await makeProject(key, "2026-04-01");
  await post(`/api/projects/${source.id}/tasks`, {
    subject: "Annual service",
    startsOn: "2026-04-01",
  });

  await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-04-06",
  });

  await runDueSchedules("2026-04-06");

  const { projects: all } = await json<{
    projects: { id: string; name: string; key: string }[];
  }>(await req("/api/projects"));
  const copy = all.find((p) => p.name === `Job ${key} — 2026-04-06`);
  expect(copy).toBeDefined();
  expect(copy?.key.length).toBeLessThanOrEqual(12);

  // And the schedule moved on rather than pausing itself.
  const { schedules } = await json<{
    schedules: { schedule: { nextOn: string; pausedAt: string | null } }[];
  }>(await req("/api/projects/schedules"));
  const mine = schedules.find((s) => s.schedule.nextOn === "2026-05-06");
  expect(mine?.schedule.pausedAt).toBeNull();
});

/**
 * The key a run is given is one `readKey` will accept, whatever the template
 * is called — asserted against the validator itself rather than against a
 * number written here twice.
 */
test("every run key a template can produce is one the validator accepts", () => {
  for (const key of ["K", "KITCH", "KITCHEN", "MAINTENANCE1"]) {
    const made = runKey(key, "2026-10-01");
    expect(typeof readKey(made)).toBe("string");
  }
});

/**
 * The nightly run asks each business for its own today.
 *
 * It took the UTC day for everybody, which is tomorrow from five in the
 * evening across the US — so a schedule due on the 9th made its job on the
 * evening of the 8th. Run with one business's day, it leaves another's alone.
 */
test("a run for one business does not touch another's schedules", async () => {
  const source = await makeProject(
    `RD${suffix.slice(0, 3)}`.toUpperCase(),
    "2026-11-01",
  );
  const made = await post("/api/projects/schedules", {
    templateProjectId: source.id,
    everyMonths: 1,
    nextOn: "2026-11-02",
  });
  expect(made.status).toBe(201);

  const elsewhere = await runDueSchedules("2026-11-02", crypto.randomUUID());
  expect(elsewhere.made).toBe(0);
  const here = await runDueSchedules("2026-11-02", orgId);
  expect(here.made).toBeGreaterThanOrEqual(1);
});
