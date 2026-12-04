import { expect, test } from "bun:test";
import { carriedPeriods, monthStartIn, usageWindow } from "./usage-window";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/**
 * Which readings a usage charge covers — the part that double-bills or gives
 * away a month when it is wrong, silently, and reconciles either way.
 */

test("the window runs from where the last one ended to the boundary", () => {
  expect(
    usageWindow({
      periodStart: day("2026-12-01"),
      lastBilledTo: day("2026-11-01"),
      startedAt: day("2026-06-15"),
      trialEndsAt: null,
    }),
  ).toEqual({ from: day("2026-11-01"), to: day("2026-12-01"), empty: false });
});

/**
 * The first invoice has no usage, because no time has been billed yet and
 * nothing has been used.
 *
 * A subscription starting today raises its first invoice today, in advance, for
 * the month ahead. There is no closed period behind it.
 */
test("the first period bills no usage", () => {
  const first = usageWindow({
    periodStart: day("2026-12-01"),
    lastBilledTo: null,
    startedAt: day("2026-12-01"),
    trialEndsAt: null,
  });
  expect(first.empty).toBe(true);
});

/**
 * A trial's usage is free, and the first invoice is raised the day it ends.
 *
 * Without the clamp that invoice would carry every gigabyte used during the
 * free month — which is what "free for 30 days" is not.
 */
test("usage during a trial is free", () => {
  const afterTrial = usageWindow({
    periodStart: day("2026-12-15"),
    lastBilledTo: null,
    startedAt: day("2026-11-15"),
    trialEndsAt: day("2026-12-15"),
  });
  expect(afterTrial.empty).toBe(true);

  // And the period after it starts where the trial ended, not where the
  // subscription did.
  const next = usageWindow({
    periodStart: day("2027-01-15"),
    lastBilledTo: null,
    startedAt: day("2026-11-15"),
    trialEndsAt: day("2026-12-15"),
  });
  expect(next.from).toEqual(day("2026-12-15"));
  expect(next.empty).toBe(false);
});

/**
 * A meter added to a plan somebody is already on bills from when they joined.
 *
 * Those readings were recorded against the subscription and nobody has paid for
 * them. The alternative — starting from the current period — throws away money
 * that was genuinely owed, and a business is not posting readings for a meter it
 * has not set up yet.
 */
test("a meter with nothing billed yet goes back to the subscription's start", () => {
  const window = usageWindow({
    periodStart: day("2026-12-01"),
    lastBilledTo: null,
    startedAt: day("2026-09-20"),
    trialEndsAt: null,
  });
  expect(window.from).toEqual(day("2026-09-20"));
});

/**
 * The start day counts as a whole day.
 *
 * `startedAt` is the instant the first invoice was raised — two in the morning,
 * on the builder's clock. A reading taken at nine that morning belongs to the
 * subscription, so the floor is the day rather than the moment.
 */
test("the day billing began counts from its own midnight", () => {
  const window = usageWindow({
    periodStart: day("2026-12-01"),
    lastBilledTo: null,
    startedAt: new Date("2026-11-01T02:00:00.000Z"),
    trialEndsAt: null,
  });
  expect(window.from).toEqual(day("2026-11-01"));
});

/**
 * Billed twice over is nothing the second time.
 *
 * If the same boundary is processed again — a retried job, an operator
 * re-running one customer — the floor has already moved to it, so the window is
 * empty rather than a second charge for the same readings. The unique
 * constraint on the charge is the other half of this, for the attempt that
 * failed partway.
 */
test("a boundary already billed has an empty window", () => {
  const window = usageWindow({
    periodStart: day("2026-12-01"),
    lastBilledTo: day("2026-12-01"),
    startedAt: day("2026-06-01"),
    trialEndsAt: null,
  });
  expect(window.empty).toBe(true);
});

/**
 * And a boundary somehow behind what has been billed is empty, not negative.
 *
 * A clock that went backwards, or a profile whose `nextRunAt` was moved by hand.
 * The honest answer is to bill nothing rather than a window that runs backwards
 * and sums readings in a range no reading can be in.
 */
test("a boundary behind what is billed is empty rather than backwards", () => {
  const window = usageWindow({
    periodStart: day("2026-11-01"),
    lastBilledTo: day("2026-12-01"),
    startedAt: day("2026-06-01"),
    trialEndsAt: null,
  });
  expect(window.empty).toBe(true);
});

/**
 * A monthly settlement settles on the 1st where the business is.
 *
 * Not at midnight UTC: that arrives at seven in the evening on the 31st in
 * Denver, so a business there would see October's usage settled while October
 * still had five hours to run — and November's first invoice would be short by
 * whatever happened in them.
 */
test("a month starts where the business is, not where the server is", () => {
  // Nine in the evening on 31 October in Denver is already 1 November in UTC.
  const lateOnTheLast = new Date("2026-11-01T03:00:00.000Z");
  expect(monthStartIn(lateOnTheLast, "America/Denver")).toEqual(
    day("2026-10-01"),
  );
  expect(monthStartIn(lateOnTheLast, "UTC")).toEqual(day("2026-11-01"));
  // And an hour into the 1st in Denver is November for both.
  expect(
    monthStartIn(new Date("2026-11-01T07:30:00.000Z"), "America/Denver"),
  ).toEqual(day("2026-11-01"));
});

/**
 * How long something has been carried, counted forward.
 *
 * Forward because that is what the schedule does: a count that stepped backwards
 * would disagree with the dates the subscription actually billed on around any
 * month that clamped, which is the same trap the window itself avoids.
 */
test("a carried amount knows how many periods it has waited", () => {
  const monthly = (at: Date) =>
    new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));

  // Billed in January, now April: February and March went by unsettled.
  expect(carriedPeriods(day("2026-01-01"), day("2026-04-01"), monthly)).toBe(2);
  // Nothing carried: one period, settled on time.
  expect(carriedPeriods(day("2026-03-01"), day("2026-04-01"), monthly)).toBe(0);
  // A window that has not reached its first boundary yet.
  expect(carriedPeriods(day("2026-04-01"), day("2026-04-01"), monthly)).toBe(0);
});
