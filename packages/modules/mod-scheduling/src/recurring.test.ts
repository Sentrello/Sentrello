import { expect, test } from "bun:test";
import { allowedCount, isInterval, occurrences } from "./recurring";

/**
 * A series is six bookings, not one booking with a rule in it — people miss
 * one, move one, cancel the last two, and a rule cannot say any of that. What
 * is tested here is the arithmetic that decides the dates.
 */

const at = (iso: string) => new Date(iso);

test("weekly is the same wall-clock time next week, in UTC", () => {
  const dates = occurrences(at("2026-03-04T17:00:00Z"), "weekly", 3, "UTC");
  expect(dates.map((d) => d.toISOString())).toEqual([
    "2026-03-04T17:00:00.000Z",
    "2026-03-11T17:00:00.000Z",
    "2026-03-18T17:00:00.000Z",
  ]);
});

/**
 * The US moves its clocks forward on 8 March 2026. A course booked for 9am
 * Denver time before the change must still land on 9am Denver time after it
 * — not 9am UTC-minus-whatever-it-used-to-be, which is what adding a fixed
 * 7×24 hours in UTC gives.
 */
test("weekly holds the local wall-clock time across a daylight-saving change", () => {
  // 4 March 2026 09:00 MST (UTC-7) = 16:00 UTC.
  const dates = occurrences(
    at("2026-03-04T16:00:00Z"),
    "weekly",
    3,
    "America/Denver",
  );
  const local = dates.map((d) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Denver",
      hour: "numeric",
      minute: "2-digit",
      hour12: false,
    }).format(d),
  );
  // Every occurrence reads as 9:00 locally, including the one on the far
  // side of the clock change (11 March, MDT, UTC-6).
  expect(local).toEqual(["09:00", "09:00", "09:00"]);
  expect(dates.map((d) => d.toISOString())).toEqual([
    "2026-03-04T16:00:00.000Z",
    "2026-03-11T15:00:00.000Z", // an hour earlier in UTC — DST started
    "2026-03-18T15:00:00.000Z",
  ]);
});

test("fortnightly skips a week", () => {
  const dates = occurrences(
    at("2026-03-04T09:00:00Z"),
    "fortnightly",
    3,
    "UTC",
  );
  expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
    "2026-03-04",
    "2026-03-18",
    "2026-04-01",
  ]);
});

test("monthly clamps rather than sliding into the next month", () => {
  // The 31st repeated monthly is the 28th of February, not the 3rd of March —
  // otherwise the appointment walks forward for the rest of the year.
  const dates = occurrences(at("2026-01-31T10:00:00Z"), "monthly", 4, "UTC");
  expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
    "2026-01-31",
    "2026-02-28",
    "2026-03-31",
    "2026-04-30",
  ]);
});

test("one is a series of one", () => {
  expect(
    occurrences(at("2026-03-04T09:00:00Z"), "weekly", 1, "UTC"),
  ).toHaveLength(1);
  expect(
    occurrences(at("2026-03-04T09:00:00Z"), "weekly", 0, "UTC"),
  ).toHaveLength(1);
});

test("a service that does not offer a series sells one", () => {
  expect(allowedCount({ recurringMax: 0 }, 6)).toBe(1);
  expect(allowedCount({ recurringMax: 6 }, 1)).toBe(1);
  expect(allowedCount({ recurringMax: 6 }, "not a number")).toBe(1);
});

test("asking for more of a course than exists gives the course", () => {
  // Being told "no" teaches somebody nothing; they wanted the whole thing.
  expect(allowedCount({ recurringMax: 6 }, 10)).toBe(6);
  expect(allowedCount({ recurringMax: 6 }, 4)).toBe(4);
});

test("an interval is one of the three, or it is not one", () => {
  expect(isInterval("weekly")).toBe(true);
  expect(isInterval("monthly")).toBe(true);
  expect(isInterval("daily")).toBe(false);
  expect(isInterval(7)).toBe(false);
});
