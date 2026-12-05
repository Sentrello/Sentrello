import { afterAll, expect, test } from "bun:test";
import { db } from "@sentrello/db";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import {
  JOBS_SCHEMA,
  QUEUE_NAME,
  QUEUES,
  SCHEDULES,
  startJobs,
  unusableJobs,
  withoutSslMode,
} from "./index";

let boss: PgBoss | undefined;

afterAll(async () => {
  await boss?.stop({ graceful: false });
});

test("startJobs registers a cron schedule for each of its own queues", async () => {
  boss = await startJobs();
  const schedules = await boss.getSchedules();
  const byName = new Map(schedules.map((s) => [s.name, s.cron]));

  expect(Object.values(QUEUES).sort()).toEqual([
    "overdue-reminders",
    "retention",
  ]);
  for (const queue of Object.values(QUEUES)) {
    expect(byName.get(queue)).toBe(SCHEDULES[queue]);
  }
});

/**
 * A schedule for work nothing does any more is withdrawn.
 *
 * A cron lives in the database, not in a file, so a job that is renamed or a
 * module that is removed leaves its schedule behind — putting a job on a queue
 * no worker is listening to, every hour, for ever. Nothing fails and nothing
 * says so; the table just grows.
 *
 * Job names carry the module (`accounting.bank-feeds`), so renaming a module
 * renames all of its jobs at once. That is the case this exists for.
 */
test("a schedule nothing works any more is stopped", async () => {
  boss = boss ?? (await startJobs());

  // A module that was here yesterday and is not here today — and the two
  // schedules an instance updated from a release that had them still carries:
  // the hourly call to a licence server and the daily usage report.
  const gone = ["departed.nightly", "license-refresh", "telemetry"];
  for (const name of gone) {
    await boss.createQueue(name);
    await boss.schedule(name, "0 3 * * *");
  }
  expect(
    (await boss.getSchedules()).filter((s) => gone.includes(s.name)),
  ).toHaveLength(gone.length);

  // Booting again notices nothing works it.
  await boss.stop({ graceful: false });
  boss = await startJobs();

  const left = await boss.getSchedules();
  expect(left.filter((s) => gone.includes(s.name))).toEqual([]);

  // And every schedule that is still wanted survives, which is the half that
  // matters: a sweep that took the live ones with it would stop the business.
  const byName = new Map(left.map((s) => [s.name, s.cron]));
  for (const queue of Object.values(QUEUES)) {
    expect(byName.get(queue)).toBe(SCHEDULES[queue]);
  }
});

/**
 * The queue reporting a problem must not be the end of the process.
 *
 * `PgBoss extends EventEmitter` and emits `error` from the connection pool,
 * the maintenance pass, the cron timekeeper and a worker whose fetch fails —
 * none of which is a job's own handler throwing. Node throws an `error` event
 * with no listener as an uncaught exception, and the queue runs in the same
 * process that serves every screen, so an unlistened emit is the instance
 * going down.
 */
test("the queue has somebody listening when it reports an error", async () => {
  boss = boss ?? (await startJobs());
  expect(boss.listenerCount("error")).toBeGreaterThan(0);

  // And the emit itself is survivable: without a listener this line is an
  // uncaught exception rather than an assertion.
  expect(() =>
    boss?.emit("error", new Error("a maintenance pass failed")),
  ).not.toThrow();
});

/**
 * A job that stops says so.
 *
 * pg-boss marks a thrown handler for retry and, once the retries are spent,
 * leaves it `failed` — emitting nothing and logging nothing. Everything on
 * these queues charges, emails, posts or expires something, so a run that
 * dies quietly is the worst shape a failure can take here.
 */
test("a job that throws is reported before it is retried", async () => {
  // The shipped default looks for work every thirty seconds, which is right
  // for a queue of scheduled work and far longer than a test should wait.
  const wasPoll = process.env.SENTRELLO_JOBS_POLL_SECONDS;
  process.env.SENTRELLO_JOBS_POLL_SECONDS = "2";
  const failing = await startJobs([
    {
      name: "test.always-fails",
      handler: async () => {
        throw new Error("the handler gave up");
      },
    },
  ]);
  const said: string[] = [];
  const wasError = console.error;
  console.error = (...args: unknown[]) => {
    said.push(args.map(String).join(" "));
  };
  try {
    await failing.send("test.always-fails", {});
    const deadline = Date.now() + 20_000;
    while (
      !said.some((line) => line.includes("test.always-fails")) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(250);
    }
  } finally {
    console.error = wasError;
    await failing.stop({ graceful: false });
    if (wasPoll === undefined) {
      process.env.SENTRELLO_JOBS_POLL_SECONDS = undefined;
    } else {
      process.env.SENTRELLO_JOBS_POLL_SECONDS = wasPoll;
    }
  }

  expect(said.some((line) => line.includes("test.always-fails failed"))).toBe(
    true,
  );
}, 30_000);

test("sslmode is stripped so an explicit CA is not overridden by the URL", () => {
  expect(
    withoutSslMode(
      "postgresql://u:p@host.example:25060/db?sslmode=require&application_name=x",
    ),
  ).toBe("postgresql://u:p@host.example:25060/db?application_name=x");

  // nothing else is disturbed
  expect(withoutSslMode("postgresql://u:p@host/db")).toBe(
    "postgresql://u:p@host/db",
  );
  expect(withoutSslMode("not a url")).toBe("not a url");
});

/**
 * One module's bad job costs only that job.
 *
 * `registerJob` takes a cron expression as free text from a module, and a
 * module in another package writing six fields where five belong — or a
 * queue name pg-boss will not have — threw out of this loop. `startJobs` is
 * awaited at module scope in the server's boot, uncaught, so that was not one
 * job missing: it was every job registered after it, the retention sweep
 * among them, and no instance at all.
 *
 * The same argument the loader settled for `register` and the migrations, one
 * process further on.
 */
test("a module's unusable job does not take the other jobs with it", async () => {
  await boss?.stop({ graceful: false });

  boss = await startJobs([
    {
      name: "broken.nightly",
      // Not a cron expression at all, and it arrived as free text from
      // a module nobody here can edit.
      cron: "every other tuesday",
      handler: async () => {},
    },
    { name: "good.nightly", cron: "0 4 * * *", handler: async () => {} },
  ]);

  const byName = new Map(
    (await boss.getSchedules()).map((s) => [s.name, s.cron]),
  );
  // The module after the bad one is scheduled, and so is the platform's own.
  expect(byName.get("good.nightly")).toBe("0 4 * * *");
  expect(byName.get(QUEUES.retention)).toBe(SCHEDULES[QUEUES.retention]);
  expect(byName.has("broken.nightly")).toBe(false);
  // And the queue exists and is worked, which is what makes a job the loop
  // never reached different from one it reached and could not schedule.
  expect(await boss.getQueue("good.nightly")).not.toBeNull();
});

/**
 * A job the queue would not have, said out loud where monitoring can hear it.
 *
 * A module hands its cron over as free text — `registerJob({ cron })` — and one
 * pg-boss will not parse throws. The loop around that is right and stays: one
 * module's bad job must cost only that job, not every job registered after it.
 * What was missing is the other half. The boot logged a line, and from then on
 * an instance whose nightly work had stopped was indistinguishable from a
 * healthy one: `/healthz` said `ok`, the module was loaded, its screens worked,
 * and the thing it was there for never happened again.
 *
 * `modules_failed` has been on `/healthz` for exactly this reason one layer up,
 * and `monitor.sh` alerts on it. This is the same fault one process further in.
 */
test("a job with a cron the queue refuses is named, and the rest still run", async () => {
  const withBad = await startJobs([
    {
      name: "test.bad-cron",
      cron: "every other tuesday",
      handler: async () => {},
    },
  ]);
  try {
    expect(unusableJobs()).toContain("test.bad-cron");

    // The half that matters more: everything else was still set up. This used
    // to throw out of the loop, and `startJobs` is awaited at module scope in
    // the server's boot with nothing catching it — so one module's typo was not
    // one missing job, it was no instance at all.
    const byName = new Map(
      (await withBad.getSchedules()).map((s) => [s.name, s.cron]),
    );
    for (const queue of Object.values(QUEUES)) {
      expect(byName.get(queue)).toBe(SCHEDULES[queue]);
    }
  } finally {
    await withBad.stop({ graceful: false });
  }

  // And a restart that fixes the cron clears the report, rather than leaving an
  // alert that can only be cleared by editing a file.
  const fixed = await startJobs([
    { name: "test.bad-cron", cron: "0 4 * * *", handler: async () => {} },
  ]);
  try {
    expect(unusableJobs()).toEqual([]);
  } finally {
    await fixed.stop({ graceful: false });
  }
}, 60_000);

/**
 * pg-boss 12 refuses a `:` in a queue name, and `QUEUE_NAME` says the same.
 *
 * Module jobs were `crm:forms-digest` until pg-boss 12, which would have
 * refused every one of them at `createQueue`. The loader joins with a `.`
 * now, and `apps/server` checks every registered name against `QUEUE_NAME`.
 * This is what keeps that pattern honest: the real library, asked directly.
 */
test("a queue name with a colon is refused, as QUEUE_NAME predicts", async () => {
  const withColon = await startJobs([
    { name: "test:colon", cron: "0 4 * * *", handler: async () => {} },
  ]);
  try {
    expect(QUEUE_NAME.test("test:colon")).toBe(false);
    expect(unusableJobs()).toContain("test:colon");
    expect(QUEUE_NAME.test("test.colon")).toBe(true);
  } finally {
    await withColon.stop({ graceful: false });
  }
}, 60_000);

/** The schema is v12's own, so the release before this one finds `pgboss` untouched. */
test("pg-boss 12 keeps its tables in their own schema", async () => {
  const started = await startJobs();
  try {
    const rows = (await db.execute(
      sql`select table_schema from information_schema.tables where table_name = 'job' and table_schema like 'pgboss%'`,
    )) as unknown as { table_schema: string }[];
    expect(rows.map((r) => r.table_schema)).toContain(JOBS_SCHEMA);
  } finally {
    await started.stop({ graceful: false });
  }
}, 60_000);
