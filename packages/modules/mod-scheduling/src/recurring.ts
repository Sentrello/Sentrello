/**
 * Booking a course rather than an appointment.
 *
 * Six weekly physio sessions, a month of Tuesday lessons, a fortnightly clean.
 * The customer picks one time and takes the series, which is how these are
 * actually sold — and the alternative is six trips through the same form, with
 * the fourth one taken by somebody else halfway through.
 *
 * Each occurrence is its own booking. That is the important decision: people
 * miss one, move one, cancel the last two. A single row with a rule in it
 * cannot express any of that, and every calendar that tried has ended up
 * storing exceptions to its own rule.
 */

import { utcToZoned, zonedTimeToUtc } from "./slots";

export type RecurringInterval = "weekly" | "fortnightly" | "monthly";

export const INTERVALS: RecurringInterval[] = [
  "weekly",
  "fortnightly",
  "monthly",
];

export function isInterval(value: unknown): value is RecurringInterval {
  return (
    typeof value === "string" && INTERVALS.includes(value as RecurringInterval)
  );
}

/**
 * The dates a series falls on.
 *
 * "Same time next week" means the same *wall-clock* time in the business's
 * own zone — not the same UTC instant. Adding 7 × 24 hours in UTC lands an
 * hour off whenever a daylight-saving change falls inside the series, so the
 * step is taken on the local calendar date and the local time-of-day is
 * reapplied afterwards, the same way {@link zonedTimeToUtc} resolves any
 * other wall-clock time. Monthly clamps rather than overflowing — the 31st
 * of January repeated monthly is the 28th of February, not the 3rd of March,
 * or somebody's appointment quietly moves into the following month for the
 * rest of the year.
 */
export function occurrences(
  first: Date,
  interval: RecurringInterval,
  count: number,
  timeZone: string,
): Date[] {
  const times = Math.max(1, Math.trunc(count));
  const out: Date[] = [];

  const { date, time } = utcToZoned(first, timeZone);
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];

  for (let i = 0; i < times; i += 1) {
    if (interval === "monthly") {
      const next = new Date(Date.UTC(y, m - 1, d));
      next.setUTCMonth(next.getUTCMonth() + i);
      // Overflowed into the following month: step back to the last day of the
      // month that was meant.
      if (next.getUTCDate() < d) next.setUTCDate(0);
      out.push(zonedTimeToUtc(next.toISOString().slice(0, 10), time, timeZone));
      continue;
    }
    const days = interval === "fortnightly" ? 14 : 7;
    const next = new Date(Date.UTC(y, m - 1, d) + i * days * 24 * 3600_000);
    out.push(zonedTimeToUtc(next.toISOString().slice(0, 10), time, timeZone));
  }

  return out;
}

/** How many of a series a service will sell. 0 means it is not offered. */
export function allowedCount(
  service: { recurringMax: number },
  wanted: unknown,
): number {
  if (service.recurringMax <= 0) return 1;
  const asked = Number(wanted);
  if (!Number.isInteger(asked) || asked <= 1) return 1;
  // Capped rather than refused: somebody asking for ten of a six-week course
  // wants the course, and being told "no" teaches them nothing.
  return Math.min(asked, service.recurringMax);
}
