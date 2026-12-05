import { expect, test } from "bun:test";
import {
  addWorkingDays,
  type Calendar,
  DEFAULT_CALENDAR,
  finishFrom,
  isWorkingDay,
  nextWorkingDay,
  shiftWorkingDays,
  startAfter,
  workingDaysBetween,
} from "./calendar";

/**
 * The arithmetic every date in this module rests on.
 *
 * Tested here rather than through a route because that is where it lives, and
 * because the failures worth catching are all off-by-one: a plan wrong by a
 * weekend is a customer promised a date the business cannot meet, and it is
 * wrong in the same direction every single time.
 *
 * Dates below are real. 2026-09-07 is a Monday; 2026-09-05 and -06 are the
 * weekend before it. Checked, not assumed — a test built on a wrong weekday
 * asserts nothing and passes.
 */

const MON = "2026-09-07";
const FRI = "2026-09-04";
const SAT = "2026-09-05";

test("the dates these tests are built on really are the days they claim", () => {
  // getUTCDay: 0 Sunday, 1 Monday ... 6 Saturday.
  expect(new Date(`${MON}T00:00:00Z`).getUTCDay()).toBe(1);
  expect(new Date(`${FRI}T00:00:00Z`).getUTCDay()).toBe(5);
  expect(new Date(`${SAT}T00:00:00Z`).getUTCDay()).toBe(6);
});

test("a weekend is not a working day, and a Monday is", () => {
  expect(isWorkingDay(SAT, DEFAULT_CALENDAR)).toBe(false);
  expect(isWorkingDay(MON, DEFAULT_CALENDAR)).toBe(true);
});

test("a holiday is not a working day even when it is a Monday", () => {
  const cal: Calendar = { weekdays: [1, 2, 3, 4, 5], holidays: [MON] };
  expect(isWorkingDay(MON, cal)).toBe(false);
  // And the day after it is, so one holiday does not swallow the week.
  expect(isWorkingDay("2026-09-08", cal)).toBe(true);
});

test("a Saturday start is pulled forward to the Monday", () => {
  expect(nextWorkingDay(SAT, DEFAULT_CALENDAR)).toBe(MON);
  // A working day is already the answer; it must not be pushed on by one.
  expect(nextWorkingDay(MON, DEFAULT_CALENDAR)).toBe(MON);
});

/**
 * The weekend, which is the whole reason this file exists.
 */
test("Friday plus one working day is Monday", () => {
  expect(addWorkingDays(FRI, 1, DEFAULT_CALENDAR)).toBe(MON);
});

test("a bank holiday Monday pushes Friday plus one to the Tuesday", () => {
  const cal: Calendar = { weekdays: [1, 2, 3, 4, 5], holidays: [MON] };
  expect(addWorkingDays(FRI, 1, cal)).toBe("2026-09-08");
});

test("working days can be counted backwards", () => {
  expect(addWorkingDays(MON, -1, DEFAULT_CALENDAR)).toBe(FRI);
});

/**
 * Both ends count. Every date library disagrees and every person agrees.
 */
test("a task that starts and finishes the same day is one day long", () => {
  expect(workingDaysBetween(MON, MON, DEFAULT_CALENDAR)).toBe(1);
  expect(finishFrom(MON, 1, DEFAULT_CALENDAR)).toBe(MON);
});

test("a three-day task starting Thursday finishes Monday", () => {
  const THU = "2026-09-03";
  expect(finishFrom(THU, 3, DEFAULT_CALENDAR)).toBe(MON);
  expect(workingDaysBetween(THU, MON, DEFAULT_CALENDAR)).toBe(3);
});

test("a week is five working days, not seven", () => {
  expect(workingDaysBetween(MON, "2026-09-11", DEFAULT_CALENDAR)).toBe(5);
});

test("finish never precedes start, whatever duration is passed", () => {
  for (const d of [-5, 0, 1]) {
    expect(finishFrom(MON, d, DEFAULT_CALENDAR) >= MON).toBe(true);
  }
});

/**
 * The successor rule: one working day after the predecessor finishes, plus lag.
 */
test("a successor starts the next working day after its predecessor", () => {
  expect(startAfter(FRI, 0, DEFAULT_CALENDAR)).toBe(MON);
});

test("positive lag opens a gap, negative lag overlaps", () => {
  expect(startAfter(MON, 1, DEFAULT_CALENDAR)).toBe("2026-09-09");
  // The plasterer starting before the electrician has quite finished.
  expect(startAfter(MON, -1, DEFAULT_CALENDAR)).toBe(MON);
});

/**
 * A calendar with no working days in it would loop for ever.
 *
 * Not hypothetical: the working week is a screen somebody can clear, and every
 * function here walks forward until it lands on a working day. This is the one
 * input that could hang a request.
 */
test("a calendar with no working days falls back rather than hanging", () => {
  const none: Calendar = { weekdays: [], holidays: [] };
  expect(isWorkingDay(MON, DEFAULT_CALENDAR)).toBe(true);
  expect(nextWorkingDay(SAT, none)).toBe(MON);
  expect(addWorkingDays(FRI, 1, none)).toBe(MON);
  expect(workingDaysBetween(MON, "2026-09-11", none)).toBe(5);
});

test("a week of holidays does not hang either", () => {
  const shut: Calendar = {
    weekdays: [1, 2, 3, 4, 5],
    holidays: [MON, "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11"],
  };
  // The Monday after the shut week.
  expect(nextWorkingDay(MON, shut)).toBe("2026-09-14");
});

/**
 * A copied plan, moved on the working week: a shut day in the new window is
 * stepped over, and a date before the template's start stays before the copy's.
 */
test("shifting by working days steps over shut days, both ways", () => {
  const cal = { weekdays: [1, 2, 3, 4, 5], holidays: ["2026-10-13"] };
  // Third working day of a job begun Monday 7 Sep, copied to Monday 12 Oct
  // with the Tuesday shut: Wednesday is the second day, Thursday the third.
  expect(shiftWorkingDays("2026-09-09", "2026-09-07", "2026-10-12", cal)).toBe(
    "2026-10-15",
  );
  // The Friday before a Monday start is one working day before the copy's.
  expect(shiftWorkingDays("2026-09-04", "2026-09-07", "2026-10-12", cal)).toBe(
    "2026-10-09",
  );
});
