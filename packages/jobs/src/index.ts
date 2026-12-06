import { sweepAllRetention } from "@sentrello/db/retention";
import { dbSsl } from "@sentrello/db/ssl";
import { PgBoss } from "pg-boss";
import { runReminders } from "./reminders";

/**
 * The schema pg-boss 12 keeps its tables in, beside v10's `pgboss`.
 *
 * pg-boss 11 and later refuse to migrate a v10 schema (version 24; the oldest
 * migration 12.x carries starts from 25), and converting it would be no better:
 * `sentrello rollback` keeps the data, so the release before this one starts
 * on pg-boss 10 against whatever is here, and has to find `pgboss` as it left
 * it. So the new major gets a schema of its own and the old one is left alone
 * for the life of 2.x (#19).
 */
export const JOBS_SCHEMA = "pgboss_v12";

/**
 * What pg-boss 12 accepts as a queue name (`assertObjectName`). A `:` is not
 * in it, which is why module jobs are `crm.forms-digest` and not `crm:…`.
 */
export const QUEUE_NAME = /^[\w.\-/]+$/;

/** How long a finished job stays before maintenance deletes it: a week. */
const KEEP_FINISHED_SECONDS = 7 * 24 * 60 * 60;

/** Drops `sslmode` from a connection string, leaving everything else intact. */
export function withoutSslMode(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("sslmode");
    return parsed.toString();
  } catch {
    return url; // not a URL we can parse; hand it back untouched
  }
}

export const QUEUES = {
  overdueReminders: "overdue-reminders",
  retention: "retention",
} as const;

/** cron schedules, UTC */
export const SCHEDULES: Record<string, string> = {
  /**
   * Hourly, and the job decides whether it is morning yet.
   *
   * This read `0 8 * * *` and the comment beside the sweep said "eight o'clock"
   * — eight o'clock **UTC**, which is two in the morning in Denver and nine or
   * ten in Berlin. pg-boss parses a cron in UTC unless told otherwise, and there
   * is nowhere to tell it: the schedule is registered once at boot and the
   * timezone belongs to the organization.
   *
   * So the hour moved into the job, which already reads that timezone to count
   * the days a rule is offset from. Every row it writes is one per rule per
   * invoice, so an hourly sweep sends the same letters once and no more — and an
   * hour the process spent restarting is caught up on the next one rather than
   * skipped for the day.
   */
  [QUEUES.overdueReminders]: "0 * * * *",
  /**
   * Once a night, not once a minute.
   *
   * Nothing about retention is urgent to the hour, and a sweep that runs while
   * the office does is a sweep competing with the application for the same
   * rows. The trash purge is every minute because a restore screen has to be
   * right immediately; this has no such promise to keep. Off the hour and away
   * from the others, so the one long-running job of the night has the box to
   * itself.
   */
  [QUEUES.retention]: "23 3 * * *",
};

/** A job a module asked the host to run. */
export interface ModuleJob {
  name: string;
  cron?: string;
  /**
   * Run it once at startup as well as on its schedule.
   *
   * For work whose result is stale on a brand-new instance and whose schedule
   * is a whole day away — an instance installed at ten in the morning should
   * not wait until four tomorrow for the first run of something a new install
   * needs today.
   *
   * Sent to the queue rather than called, so it runs where every other job
   * runs: off the boot path, with pg-boss's retries, and with a failure that
   * cannot take the instance down with it.
   */
  runAtBoot?: boolean;
  handler: () => Promise<unknown>;
}

/**
 * Starts the core queues, plus any a loaded module registered.
 *
 * Module jobs are namespaced so two modules cannot collide on a queue name,
 * and so a job left behind by a module that is no longer installed is obvious
 * in the pg-boss tables.
 */
export async function startJobs(moduleJobs: ModuleJob[] = []) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");

  // pg-boss uses node-postgres, which verifies TLS strictly. A managed
  // provider's private CA has to be supplied explicitly or the connection is
  // refused with SELF_SIGNED_CERT_IN_CHAIN.
  //
  // `sslmode` in the connection string is parsed by pg-connection-string and
  // wins over an explicit `ssl` option, so it has to come out of the URL for
  // the CA to take effect.
  const ssl = dbSsl();
  /**
   * A small pool, deliberately.
   *
   * pg-boss defaults to ten connections and holds them open for the life of
   * the process. This instance runs a handful of jobs a day — invoices at
   * eight, reminders on the quarter hour, a promo fetch — and none of them
   * runs alongside another for long.
   *
   * Ten idle connections is most of a managed database's allowance spent on
   * work that is not happening: sentrello.com's own is capped at 25, and eight
   * of them were pg-boss sitting still. The application pool, the platform's
   * own agent and a scheduler take the rest, which leaves an outage one
   * restart away.
   *
   * `SENTRELLO_JOBS_POOL` for a host that genuinely runs more.
   */
  const jobsPool = Math.max(
    2,
    Math.trunc(Number(process.env.SENTRELLO_JOBS_POOL ?? 3)) || 3,
  );
  /**
   * How often each worker looks for work.
   *
   * Two seconds is the default, and it is the right one for a queue that
   * takes work as it arrives. Nothing here does. Every job in this product
   * is on a schedule — invoices at eight, reminders on the quarter hour —
   * and the longest any of them waits under this setting is thirty seconds.
   *
   * Measured on sentrello.com before changing it: pg-boss had run 92,654
   * sequential scans against a 123-row table, which was more database work
   * than the entire business generated. A managed instance is billed for
   * that and a small one feels it.
   *
   * A worker option since pg-boss 12, passed to every `work()` in `setUpJob`.
   * The constructor no longer takes it, and left there it would be dropped.
   */
  const pollingIntervalSeconds = Math.max(
    2,
    Math.trunc(Number(process.env.SENTRELLO_JOBS_POLL_SECONDS ?? 30)) || 30,
  );
  const boss = new PgBoss({
    connectionString: ssl ? withoutSslMode(url) : url,
    max: jobsPool,
    schema: JOBS_SCHEMA,
    /**
     * How often it checks on jobs that are running.
     *
     * Supervision is what notices a job that outlived its expiry (fifteen
     * minutes by default) and puts it back for a retry. Every five minutes
     * catches one well inside that window, at a fifth of the queries of the
     * sixty-second default, the same trade as the polling interval above.
     */
    superviseIntervalSeconds: 300,
    /**
     * And how often it tidies up: once a day, chosen rather than inherited.
     *
     * Maintenance is what deletes finished jobs (`deleteAfterSeconds`, set per
     * queue in `setUpJob`). At a handful of jobs a day and a week's retention,
     * a daily pass keeps the table at a week and a day at most.
     */
    maintenanceIntervalSeconds: 24 * 60 * 60,
    ...(ssl ? { ssl } : {}),
  });
  await boss.start();

  /**
   * Somebody listening when the queue itself goes wrong.
   *
   * `PgBoss extends EventEmitter` and emits `error` from four places that
   * have nothing to do with a job's own handler: the connection pool
   * (`src/db.js`), the maintenance and monitoring passes (`src/boss.js`), the
   * cron timekeeper (`src/timekeeper.js`), and a worker whose *fetch* fails
   * (`src/manager.js`). Node's rule for an `error` event with no listener is
   * to throw it as an uncaught exception — and the queue runs inside the same
   * process that serves every screen, so a database blip during a maintenance
   * pass took the whole instance down. Nothing in this repository was
   * listening.
   *
   * Logged rather than acted on, deliberately. pg-boss recovers from all four
   * on its own next pass; what was missing was a process that survives them
   * and a line saying what happened.
   */
  boss.on("error", (err) => {
    console.error("[jobs] the queue reported an error", err);
  });

  const all: ModuleJob[] = [
    {
      name: QUEUES.overdueReminders,
      /**
       * The rule-driven chase, which falls back to the built-in weekly one
       * for a business that has configured nothing.
       */
      handler: () => runReminders(new Date()),
    },
    {
      /**
       * Every module's logs, brought back inside the windows they declared.
       *
       * One job for all of them rather than one each: the budget that stops a
       * first sweep running until breakfast has to be shared to mean anything,
       * and a module that forgets to register a job is a table nobody prunes.
       */
      name: QUEUES.retention,
      handler: () => sweepAllRetention(),
    },
    ...moduleJobs,
  ];

  /** Jobs that could not be set up at all, so nothing tries to tidy them. */
  const unusable = new Set<string>();
  // Emptied on every start, so a restart that fixes a job also clears the alert.
  UNUSABLE_JOBS.length = 0;
  for (const job of all) {
    /*
     * One module's bad job costs only that job.
     *
     * A cron is free text a module hands over — `registerJob({ cron })` — and
     * a module in another package writing something cron-parser will not
     * have threw straight out of this loop. `startJobs` is awaited at module
     * scope in the server's boot and nothing catches it, so that was not one
     * job missing: it was every job registered after it, the retention sweep
     * among them, and no instance at all.
     *
     * The same argument the loader settles for `register` and the migrations,
     * one process further on: a module that cannot start must not stop the
     * business invoicing today.
     */
    try {
      await setUpJob(boss, job, pollingIntervalSeconds);
    } catch (err) {
      unusable.add(job.name);
      console.error(
        `[jobs] ${job.name} could not be set up and will not run: ${(err as Error).message}`,
      );
    }
  }

  UNUSABLE_JOBS.push(...unusable);

  await forgetOrphanedSchedules(
    boss,
    new Set(all.filter((job) => !unusable.has(job.name)).map((j) => j.name)),
  );

  return boss;
}

/**
 * Jobs this process could not set up, for anything that is watching.
 *
 * A module hands over a cron as free text, and one pg-boss will not parse means
 * that job never runs again on that instance. The boot logs a line and then the
 * instance is indistinguishable from a healthy one: `/healthz` said `ok`, the
 * module loaded, its screens work, and the nightly thing it is there for
 * simply does not happen. `modules_failed` is already on `/healthz` for exactly
 * this reason one layer up; this is the same fault one process further in.
 *
 * A module-scope array rather than a return value, because the reader is the
 * health endpoint and there is one queue per process — the same shape
 * `failedBundles` uses.
 */
const UNUSABLE_JOBS: string[] = [];

export function unusableJobs(): string[] {
  return [...UNUSABLE_JOBS];
}

/** One job's queue, worker and schedule. Throws if pg-boss will not have it. */
async function setUpJob(
  boss: PgBoss,
  job: ModuleJob,
  pollingIntervalSeconds: number,
): Promise<void> {
  // The queue has to exist before work()/schedule(), and it is where
  // retention lives now that pg-boss has no archive.
  //
  // Nothing is ever queued with a payload: every job is a schedule or a boot
  // run, both set up again here on every start. That is what let the move to
  // pg-boss 12's schema copy nothing across (#19). If a module ever enqueues
  // real work, the next move to a new schema loses whatever is waiting.
  await boss.createQueue(job.name, {
    deleteAfterSeconds: KEEP_FINISHED_SECONDS,
  });
  await boss.work(job.name, { pollingIntervalSeconds }, async () => {
    /**
     * A failure says so, then fails.
     *
     * pg-boss catches whatever a handler throws, marks the job for retry,
     * and after `retry_limit` attempts (two, by default) leaves it in the
     * `failed` state — without emitting anything and without writing a
     * line anywhere. So the retention sweep and the overdue chase could
     * both stop for good and the only evidence would be
     * a row in a table nobody opens. Re-thrown after the log, because the
     * retry is the useful half of that behaviour; the silence was not.
     */
    try {
      await job.handler();
    } catch (err) {
      console.error(`[jobs] ${job.name} failed`, err);
      throw err;
    }
  });
  const cron = job.cron ?? SCHEDULES[job.name];
  if (cron) await boss.schedule(job.name, cron);
  if (job.runAtBoot) await boss.send(job.name, {});
}

/**
 * Schedules for work nothing does any more.
 *
 * A cron lives in the database, not in this file. So a job that is renamed, or
 * a module that is removed, leaves its schedule behind — and it keeps firing, putting a job on a queue no worker is listening to,
 * every hour, for ever. Nothing fails; the table just grows, and the first
 * anybody knows is a database bigger than the business that owns it.
 *
 * Job names are namespaced by module (`pro-accounting:recurring-bills`), so
 * renaming a module renames every one of its jobs at once. That is the case
 * this was written for.
 *
 * Only schedules are withdrawn, never queues or the jobs on them: an unworked
 * queue may be holding something somebody still wants, and deciding that is not
 * a thing to do at boot.
 */
async function forgetOrphanedSchedules(
  boss: PgBoss,
  wanted: Set<string>,
): Promise<void> {
  try {
    const scheduled = await boss.getSchedules();
    for (const schedule of scheduled) {
      if (wanted.has(schedule.name)) continue;
      await boss.unschedule(schedule.name);
      console.warn(
        `[jobs] stopped the schedule for ${schedule.name}: nothing works that queue any more`,
      );
    }
  } catch (err) {
    /*
     * Tidying is not worth failing a boot over. An instance that cannot read
     * its own schedules still has every job it registered a moment ago.
     */
    console.warn(`[jobs] could not check for stale schedules: ${err}`);
  }
}

export { lateFeeFor, rulesDue, runReminders } from "./reminders";
