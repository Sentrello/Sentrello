import { expect, test } from "bun:test";
import { overdueRun } from "../modules/pro-accounting/ui/src/schedule-day";

/**
 * A schedule due today is due today, not late.
 *
 * `nextRunAt` holds a day, kept as midnight, and the sweep that acts on it runs
 * once a night at an hour nobody chose. Compared with the clock, every schedule
 * due today was painted as slipped from midnight until the job happened to run —
 * a warning on for a few hours every single morning, which is a warning somebody
 * learns to ignore. The one it exists for is the schedule whose day has gone and
 * which nothing raised.
 */
test("a schedule due today is not shown as slipped", () => {
  const due = "2026-09-29T00:00:00.000Z";
  expect(overdueRun(due, "2026-09-29")).toBe(false);
  // And the morning after, when the night's run should have raised it.
  expect(overdueRun(due, "2026-09-30")).toBe(true);
  // Days before that are unambiguously somebody's problem.
  expect(overdueRun("2026-09-20T00:00:00.000Z", "2026-09-29")).toBe(true);
});

test("a schedule due tomorrow is never slipped", () => {
  expect(overdueRun("2026-10-01T00:00:00.000Z", "2026-09-29")).toBe(false);
});
