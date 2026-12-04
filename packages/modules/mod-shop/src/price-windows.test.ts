import { expect, test } from "bun:test";
import { covers } from "./price-windows";

/**
 * When a windowed price is on, which is the half of this feature that has no
 * database in it and all of the ways to be wrong.
 *
 * The example it was built from: Monday to Friday, noon until four. And the one
 * that makes it hard: a late licence from nine at night until two in the
 * morning, where "Friday's offer" has to still be on at one o'clock on Saturday
 * morning. Getting that wrong is the difference between a bar's last two hours
 * being on offer and not.
 */
const NOON_TO_FOUR = {
  weekdays: [1, 2, 3, 4, 5],
  startMinute: 12 * 60,
  endMinute: 16 * 60,
};

/** ISO weekdays in, JavaScript's numbering out, because `partsIn` gives that. */
const at = (isoWeekday: number, hours: number, minutes = 0) => ({
  weekday: isoWeekday === 7 ? 0 : isoWeekday,
  hours,
  minutes,
});

test("a weekday lunchtime deal is on at noon and off at four", () => {
  expect(covers(NOON_TO_FOUR, at(3, 12, 0))).toBe(true);
  expect(covers(NOON_TO_FOUR, at(3, 15, 59))).toBe(true);

  // The end is exclusive, so two windows meeting at four never both apply.
  expect(covers(NOON_TO_FOUR, at(3, 16, 0))).toBe(false);
  expect(covers(NOON_TO_FOUR, at(3, 11, 59))).toBe(false);
});

test("a Monday-to-Friday deal is off at the weekend", () => {
  expect(covers(NOON_TO_FOUR, at(5, 13))).toBe(true);
  expect(covers(NOON_TO_FOUR, at(6, 13))).toBe(false);
  expect(covers(NOON_TO_FOUR, at(7, 13))).toBe(false);
});

/**
 * The late licence, and the reason the day a window belongs to is the day it
 * starts.
 *
 * Friday only, nine at night until two in the morning. One o'clock on Saturday
 * morning is inside it; one o'clock on Friday morning is not, because that is
 * Thursday's night and Thursday is not on the list.
 */
const LATE_FRIDAY = {
  weekdays: [5],
  startMinute: 21 * 60,
  endMinute: 2 * 60,
};

test("a window that crosses midnight belongs to the day it starts", () => {
  expect(covers(LATE_FRIDAY, at(5, 21, 0))).toBe(true);
  expect(covers(LATE_FRIDAY, at(5, 23, 30))).toBe(true);

  // Saturday, small hours: still Friday's offer.
  expect(covers(LATE_FRIDAY, at(6, 0, 30))).toBe(true);
  expect(covers(LATE_FRIDAY, at(6, 1, 59))).toBe(true);
  expect(covers(LATE_FRIDAY, at(6, 2, 0))).toBe(false);

  // Friday's own small hours are Thursday's night, and Thursday is not listed.
  expect(covers(LATE_FRIDAY, at(5, 1, 0))).toBe(false);

  // And Saturday evening is not Friday.
  expect(covers(LATE_FRIDAY, at(6, 22, 0))).toBe(false);
});

/** Sunday is 7 going in and 0 coming out of the clock; both ends must agree. */
test("Sunday is the same day at both ends", () => {
  const sundayRoast = {
    weekdays: [7],
    startMinute: 11 * 60,
    endMinute: 15 * 60,
  };
  expect(covers(sundayRoast, at(7, 12))).toBe(true);
  expect(covers(sundayRoast, at(1, 12))).toBe(false);

  const lateSunday = { weekdays: [7], startMinute: 23 * 60, endMinute: 60 };
  expect(covers(lateSunday, at(7, 23, 30))).toBe(true);
  // Monday's small hours belong to Sunday's window.
  expect(covers(lateSunday, at(1, 0, 30))).toBe(true);
});

/**
 * An unfinished schedule charges the ordinary price.
 *
 * No weekdays is what a half-filled form produces, and reading it as "every
 * day" would put a shop on offer permanently because somebody opened a screen
 * and left.
 */
test("a window with no days is off, not on every day", () => {
  expect(covers({ ...NOON_TO_FOUR, weekdays: [] }, at(3, 13))).toBe(false);
});

/** All day, written the way somebody would write it. */
test("midnight to midnight is the whole of its days", () => {
  const allDay = { weekdays: [6, 7], startMinute: 0, endMinute: 24 * 60 };
  expect(covers(allDay, at(6, 0, 0))).toBe(true);
  expect(covers(allDay, at(6, 23, 59))).toBe(true);
  expect(covers(allDay, at(5, 12))).toBe(false);
});
