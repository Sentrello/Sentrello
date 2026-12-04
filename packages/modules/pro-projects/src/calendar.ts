/**
 * Working days, which every date in this module is counted in.
 *
 * A three-day task starting Thursday finishes Monday. Say that in calendar
 * days and the plan is wrong by the weekend, every time, for every task — and
 * wrong in the direction that makes a business promise a customer a date it
 * cannot meet.
 *
 * Pure functions over `YYYY-MM-DD` strings. No Date arithmetic escapes this
 * file, and no timezone can reach it: a day is a string, `2026-09-07` is the
 * seventh of September everywhere, and the bug where a task planned for Monday
 * shows as Sunday to somebody in another timezone cannot be written.
 */

/** Which days the business works, and which days it is shut. */
export type Calendar = {
  /** Sunday is 0, matching `Date#getDay`. */
  weekdays: number[];
  /** `YYYY-MM-DD`, the days it is shut regardless of the weekday. */
  holidays: string[];
};

/**
 * Monday to Friday, nothing off.
 *
 * The default for a business that has not said otherwise, and deliberately not
 * an empty week: a calendar with no working days makes every duration
 * calculation loop for ever, which is a worse first experience than a wrong
 * assumption somebody can correct in one screen.
 */
export const DEFAULT_CALENDAR: Calendar = {
  weekdays: [1, 2, 3, 4, 5],
  holidays: [],
};

const DAY_MS = 86_400_000;

/** A `YYYY-MM-DD` string as a UTC instant, so no local zone can shift it. */
function parse(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** Back to `YYYY-MM-DD`. */
function format(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Whether this is a day the business works. */
export function isWorkingDay(day: string, cal: Calendar): boolean {
  if (cal.holidays.includes(day)) return false;
  return cal.weekdays.includes(new Date(parse(day)).getUTCDay());
}

/**
 * A calendar with at least one working day in it.
 *
 * Every loop below walks forward until it lands on a working day. A calendar
 * with none would never land, so the one thing that could hang a request is
 * refused here rather than guarded at each of five call sites.
 */
function usable(cal: Calendar): Calendar {
  const weekdays = cal.weekdays.filter((d) => d >= 0 && d <= 6);
  return weekdays.length ? { ...cal, weekdays } : DEFAULT_CALENDAR;
}

/** The first working day on or after `day`. */
export function nextWorkingDay(day: string, cal: Calendar): string {
  const c = usable(cal);
  let ms = parse(day);
  // Bounded: a year of shut days is somebody's data being wrong, and looping
  // for ever is a worse answer than an obviously wrong date.
  for (let i = 0; i < 366; i++) {
    if (isWorkingDay(format(ms), c)) return format(ms);
    ms += DAY_MS;
  }
  return format(ms);
}

/**
 * `count` working days after `day`, not counting `day` itself.
 *
 * `addWorkingDays("2026-09-04", 1)` — a Friday plus one — is Monday the 7th.
 */
export function addWorkingDays(
  day: string,
  count: number,
  cal: Calendar,
): string {
  const c = usable(cal);
  let ms = parse(day);
  const step = count < 0 ? -DAY_MS : DAY_MS;
  let left = Math.abs(count);
  let guard = 0;
  while (left > 0 && guard++ < 4000) {
    ms += step;
    if (isWorkingDay(format(ms), c)) left--;
  }
  return format(ms);
}

/**
 * How many working days a task occupies, counting both ends.
 *
 * A task that starts and finishes on the same working day is one day, not
 * zero. Everybody who has ever booked a day of somebody's time agrees with
 * that and no date library does.
 */
export function workingDaysBetween(
  from: string,
  to: string,
  cal: Calendar,
): number {
  const c = usable(cal);
  if (parse(to) < parse(from)) return 0;
  let ms = parse(from);
  const end = parse(to);
  let days = 0;
  let guard = 0;
  while (ms <= end && guard++ < 4000) {
    if (isWorkingDay(format(ms), c)) days++;
    ms += DAY_MS;
  }
  return days;
}

/**
 * The finish date of a task starting on `start` and lasting `duration` days.
 *
 * The start is pulled forward to a working day first: a task somebody dropped
 * on a Saturday starts Monday, because that is when the work happens.
 */
export function finishFrom(
  start: string,
  duration: number,
  cal: Calendar,
): string {
  const c = usable(cal);
  const from = nextWorkingDay(start, c);
  // Both ends count, so a one-day task finishes the day it starts.
  return addWorkingDays(from, Math.max(1, duration) - 1, c);
}

/**
 * When a successor may start, given when its predecessor finishes.
 *
 * Lag is in working days and may be negative — the plasterer starting before
 * the electrician has quite finished is how the job actually runs, and a
 * scheduler that refuses to express it gets overridden into manual mode and
 * then tells nobody anything.
 */
export function startAfter(
  predecessorEnd: string,
  lagDays: number,
  cal: Calendar,
): string {
  const c = usable(cal);
  return nextWorkingDay(addWorkingDays(predecessorEnd, 1 + lagDays, c), c);
}

/**
 * `day`, moved as many working days as `to` is from `from`.
 *
 * What a copied plan needs. Moving every date by the same number of calendar
 * days keeps the gaps on a wall calendar and breaks them on the working one:
 * a template starting Monday, copied to start on a Thursday, put its Friday
 * task on a Sunday and stretched every job across a weekend it does not work.
 * Counted in working days, the fourth day of the template is the fourth day of
 * the copy, and a duration stays the duration it was.
 *
 * Each end is pulled to a working day first, the way a task dropped on a
 * Saturday starts on Monday.
 */
export function shiftWorkingDays(
  day: string,
  from: string,
  to: string,
  cal: Calendar,
): string {
  const c = usable(cal);
  const origin = nextWorkingDay(from, c);
  const d = nextWorkingDay(day, c);
  // Both ends count in `workingDaysBetween`, so the origin itself is day 0.
  const offset =
    d >= origin
      ? workingDaysBetween(origin, d, c) - 1
      : 1 - workingDaysBetween(d, origin, c);
  return addWorkingDays(nextWorkingDay(to, c), offset, c);
}
