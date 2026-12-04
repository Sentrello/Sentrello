import { momentAt, partsIn } from "@sentrello/db/timezone";

/**
 * Automations that run because it is Monday, rather than because something
 * changed.
 *
 * The other half of what a business wants from automation. "When a deal is won"
 * covers the things that happen; a great deal of what actually needs chasing is
 * the things that *have not* happened — a quote nobody answered, a deal that has
 * gone quiet, a renewal three weeks out. Nothing changes when something fails to
 * happen, so nothing fires, and the follow-up that matters most is the one no
 * event can trigger.
 *
 * **Not a cron expression.** `0 9 * * 1` is a perfectly good way to say Monday at
 * nine to somebody who already knows, and a wall to everybody else — and this is
 * a product for businesses with fewer than twenty people, where the person
 * writing the rule is the person who owns the place. Every day, every week on a
 * day, every month on a date. If somebody genuinely needs the fourth Tuesday,
 * they can say so and it can be built; guessing that they will is how a settings
 * screen grows a field nobody uses.
 *
 * **In the business's own time.** A server rented in another country is the
 * ordinary case for a business paying for hosting, and nine o'clock there is not
 * nine o'clock here — a Monday chase went out on Sunday evening for a business
 * whose instance ran in Frankfurt, with nothing anywhere explaining why. The
 * timezone is a setting; an instance that has not set one uses the server's,
 * which is right for a box sitting in the office.
 *
 * An IANA name rather than an offset, because an offset is wrong for half the
 * year and a business that says nine o'clock means the same nine o'clock in
 * March and in November.
 */

export interface Schedule {
  /** day | week | month */
  every: "day" | "week" | "month";
  /** "09:00", where the business is. */
  at: string;
  /** 0 is Sunday, for `every: "week"`. */
  weekday?: number;
  /** 1–31 for `every: "month"`; a month too short runs on its last day. */
  day?: number;
}

function timeOf(at: string): { hours: number; minutes: number } {
  const [hours, minutes] = String(at ?? "")
    .split(":")
    .map((part) => Number.parseInt(part, 10));
  return {
    hours: Number.isFinite(hours)
      ? Math.min(23, Math.max(0, hours as number))
      : 9,
    minutes: Number.isFinite(minutes)
      ? Math.min(59, Math.max(0, minutes as number))
      : 0,
  };
}

/**
 * The most recent moment this schedule was due, at or before `now`.
 *
 * Working backwards rather than forwards is what makes this safe to ask
 * repeatedly: the answer for a given moment never changes, so a sweep that runs
 * twice in the same minute sees the same due time and fires once.
 */
export function lastDue(
  schedule: Schedule,
  now: Date,
  zone: string | null = null,
): Date | null {
  const { hours, minutes } = timeOf(schedule.at);
  const here = partsIn(now, zone);

  /*
   * The wall-clock time *there*, turned back into a moment.
   *
   * Everything below reasons in the business's own calendar — which day it is,
   * which weekday, how long the month is — and converts once at the end. Doing
   * it the other way round means asking a Date to be in a place, which is the
   * operation that does not exist.
   */
  const momentOf = (year: number, month: number, day: number) =>
    onTheClock({ year, month, day, hours, minutes }, zone);

  if (schedule.every === "day") {
    const today = momentOf(here.year, here.month, here.day);
    if (today <= now) return today;
    const yesterday = shiftDays(here, -1);
    return momentOf(yesterday.year, yesterday.month, yesterday.day);
  }

  if (schedule.every === "week") {
    const wanted = Number.isFinite(schedule.weekday)
      ? (schedule.weekday as number)
      : 1;
    // Back up to the wanted weekday, then back a week if that is still ahead.
    let back = (here.weekday - wanted + 7) % 7;
    let candidate = shiftDays(here, -back);
    if (momentOf(candidate.year, candidate.month, candidate.day) > now) {
      back += 7;
      candidate = shiftDays(here, -back);
    }
    return momentOf(candidate.year, candidate.month, candidate.day);
  }

  if (schedule.every === "month") {
    const wanted = Number.isFinite(schedule.day)
      ? Math.min(31, Math.max(1, schedule.day as number))
      : 1;

    /*
     * A month that is too short runs on its last day.
     *
     * "The 31st" in February is not a month to skip — a business that says
     * month-end means month-end, and silently doing nothing in February, April,
     * June, September and November is a rule that is wrong nearly half the year.
     */
    const onOrBefore = (year: number, month: number) => {
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return momentOf(year, month, Math.min(wanted, lastDay));
    };

    const thisMonth = onOrBefore(here.year, here.month);
    if (thisMonth <= now) return thisMonth;
    const previous = here.month === 1 ? 12 : here.month - 1;
    const year = here.month === 1 ? here.year - 1 : here.year;
    return onOrBefore(year, previous);
  }

  return null;
}

/**
 * This wall-clock time where the business is, including on the night the
 * clocks skip it.
 *
 * Half past two does not happen in New York on the second Sunday in March:
 * the clock goes from 01:59 to 03:00. `momentAt` still answers, but which side
 * of the gap it lands on depends on the zone — New York got 01:30, an hour
 * *before* the time the rule names, and London got the later side. A rule
 * for half past two ran at half past one, before whatever it was set to follow.
 *
 * So a time the clock skips is the moment the clock jumps past it: 03:30 for
 * 02:30, the way a person whose alarm was set for half past two would see it
 * go off. The repeated hour in the autumn needs nothing here — the moment
 * chosen is one of the two, and `isDue` fires once either way.
 */
export function onTheClock(
  parts: {
    year: number;
    month: number;
    day: number;
    hours: number;
    minutes: number;
  },
  zone: string | null,
): Date {
  const at = momentAt(parts, zone);
  const seen = partsIn(at, zone);
  const short =
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hours,
      parts.minutes,
    ) - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hours, seen.minutes);
  return short > 0 ? new Date(at.getTime() + short) : at;
}

/**
 * The same time of day, a number of calendar days on, where the business is.
 *
 * Not `days * 86_400_000`. A day is 23 hours on the night the clocks go
 * forward and 25 on the night they go back, so "wait a day" from nine on a
 * Saturday in March woke at ten on the Sunday, and an approval asked at nine
 * expired at ten a week later. A part day is added as elapsed time.
 */
export function daysLater(now: Date, days: number, zone: string | null): Date {
  const whole = Math.trunc(days);
  const here = partsIn(now, zone);
  const on = shiftDays(here, whole);
  const clock = onTheClock(
    { ...on, hours: here.hours, minutes: here.minutes },
    zone,
  );
  // Seconds and milliseconds, which `partsIn` does not carry.
  const within = now.getTime() % 60_000;
  return new Date(clock.getTime() + within + (days - whole) * 86_400_000);
}

/** The same calendar day, a number of days away, in the business's own terms. */
function shiftDays(
  here: { year: number; month: number; day: number },
  by: number,
): { year: number; month: number; day: number } {
  const moved = new Date(Date.UTC(here.year, here.month - 1, here.day + by));
  return {
    year: moved.getUTCFullYear(),
    month: moved.getUTCMonth() + 1,
    day: moved.getUTCDate(),
  };
}

/**
 * Whether this schedule has come round since it last ran.
 *
 * **A missed occurrence is not made up.** An instance that was off all weekend
 * comes back on Monday and runs Monday's chase, not Saturday's and Sunday's as
 * well. The alternative is a business turning its server on after a holiday and
 * watching a fortnight of reminders go out at once, which is how somebody
 * decides never to use automations again.
 */
export function isDue(
  schedule: Schedule,
  lastRunAt: Date | null,
  now: Date,
  zone: string | null = null,
): boolean {
  const due = lastDue(schedule, now, zone);
  if (!due) return false;
  if (!lastRunAt) return true;
  return lastRunAt < due;
}
