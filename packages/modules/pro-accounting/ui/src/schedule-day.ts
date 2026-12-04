/**
 * Whether a schedule's day has gone by.
 *
 * Its own file, importing nothing, because the screen that asks lives in a
 * bundle that cannot be loaded outside a running instance — `runtime.ts` throws
 * on import without a host, so a test that wanted this one function could not
 * have it. Core keeps `months.ts` apart for the same reason.
 */

/**
 * Whether the next run has already slipped past — the job has not run.
 *
 * Days, not instants. `nextRunAt` is a day, held as midnight UTC, and the sweep
 * that acts on it runs once a night at an hour nobody chose — so comparing it
 * with the clock painted every schedule due *today* as slipped from midnight
 * until the job happened to run. A warning that is on for a few hours every
 * single morning is a warning somebody learns to ignore, which costs exactly
 * the one it was for: a schedule whose day has gone and which nothing raised.
 *
 * And `today` is the business's day (`ui.businessToday()`), not UTC's: in New
 * York the UTC date turns over at eight in the evening, which painted every
 * schedule due today as slipped for the rest of it.
 */
export function overdueRun(nextRunAt: string, today: string): boolean {
  return nextRunAt.slice(0, 10) < today;
}
