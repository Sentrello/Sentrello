import { expect, test } from "bun:test";
import { parseBusy } from "./ics-read";
import { occurrences } from "./recurring";
import { bookableWindow, generateSlots } from "./slots";

/**
 * The night the clocks change.
 *
 * Every date here is the Sunday a clock moves: New York goes forward on
 * 8 March 2026 and back on 1 November, London on 29 March and 25 October. A
 * day of milliseconds is twenty-three or twenty-five hours on each, and an
 * hour sold twice is what that costs a business.
 */

const NEW_YORK = "America/New_York";
const LONDON = "Europe/London";
const sunday = (opensAt: string, closesAt: string) => [
  { weekday: 0, opensAt, closesAt },
];
const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

test("nine o'clock is nine o'clock on both sides of every change", () => {
  const nine = (date: string, timeZone: string) =>
    generateSlots({
      date,
      timeZone,
      hours: sunday("09:00", "11:00"),
      durationMinutes: 60,
      now: new Date("2026-01-01T00:00:00Z"),
    });
  expect(iso(nine("2026-03-08", NEW_YORK))).toEqual([
    "2026-03-08T13:00:00.000Z",
    "2026-03-08T14:00:00.000Z",
  ]);
  expect(iso(nine("2026-11-01", NEW_YORK))).toEqual([
    "2026-11-01T14:00:00.000Z",
    "2026-11-01T15:00:00.000Z",
  ]);
  expect(iso(nine("2026-03-29", LONDON))).toEqual([
    "2026-03-29T08:00:00.000Z",
    "2026-03-29T09:00:00.000Z",
  ]);
  expect(iso(nine("2026-10-25", LONDON))).toEqual([
    "2026-10-25T09:00:00.000Z",
    "2026-10-25T10:00:00.000Z",
  ]);
});

test("a night that loses an hour sells three, and one that gains one sells five", () => {
  const night = (date: string, timeZone: string) =>
    generateSlots({
      date,
      timeZone,
      hours: sunday("00:00", "04:00"),
      durationMinutes: 60,
      now: new Date("2026-01-01T00:00:00Z"),
    });
  // Midnight to four is three real hours on 8 March and five on 1 November.
  expect(night("2026-03-08", NEW_YORK)).toHaveLength(3);
  expect(night("2026-11-01", NEW_YORK)).toHaveLength(5);
  expect(night("2026-03-29", LONDON)).toHaveLength(3);
  expect(night("2026-10-25", LONDON)).toHaveLength(5);
});

test("a weekly nine o'clock class stays at nine across the change", () => {
  expect(
    iso(occurrences(new Date("2026-03-01T14:00:00Z"), "weekly", 2, NEW_YORK)),
  ).toEqual(["2026-03-01T14:00:00.000Z", "2026-03-08T13:00:00.000Z"]);
  expect(
    iso(occurrences(new Date("2026-10-25T13:00:00Z"), "weekly", 2, NEW_YORK)),
  ).toEqual(["2026-10-25T13:00:00.000Z", "2026-11-01T14:00:00.000Z"]);
  expect(
    iso(occurrences(new Date("2026-03-22T09:00:00Z"), "weekly", 2, LONDON)),
  ).toEqual(["2026-03-22T09:00:00.000Z", "2026-03-29T08:00:00.000Z"]);
  expect(
    iso(occurrences(new Date("2026-10-18T08:00:00Z"), "weekly", 2, LONDON)),
  ).toEqual(["2026-10-18T08:00:00.000Z", "2026-10-25T09:00:00.000Z"]);
});

/*
 * Somebody else's standing meeting, read from their calendar. Its repeats
 * were seven days of milliseconds apart, so the busy hour moved to ten when
 * the clocks went forward and the real nine o'clock was offered for sale.
 */
const window = {
  from: new Date("2026-02-01T00:00:00Z"),
  to: new Date("2026-12-31T00:00:00Z"),
};
const meeting = (start: string, zone: string, rule: string) =>
  parseBusy(
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      `DTSTART;TZID=${zone}:${start}`,
      "DURATION:PT1H",
      `RRULE:${rule}`,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
    window,
  ).map((b) => b.startsAt.toISOString());

test("somebody's weekly nine o'clock is busy at nine after the change", () => {
  expect(meeting("20260301T090000", NEW_YORK, "FREQ=WEEKLY;COUNT=2")).toEqual([
    "2026-03-01T14:00:00.000Z",
    "2026-03-08T13:00:00.000Z",
  ]);
  expect(meeting("20261025T090000", NEW_YORK, "FREQ=WEEKLY;COUNT=2")).toEqual([
    "2026-10-25T13:00:00.000Z",
    "2026-11-01T14:00:00.000Z",
  ]);
  expect(meeting("20260328T090000", LONDON, "FREQ=DAILY;COUNT=2")).toEqual([
    "2026-03-28T09:00:00.000Z",
    "2026-03-29T08:00:00.000Z",
  ]);
  expect(meeting("20261024T090000", LONDON, "FREQ=DAILY;COUNT=2")).toEqual([
    "2026-10-24T08:00:00.000Z",
    "2026-10-25T09:00:00.000Z",
  ]);
});

test("a Monday evening in New York repeats on Mondays, not on UTC's Tuesdays", () => {
  // Eight in the evening there is one in the morning the next day in UTC.
  expect(
    meeting("20261026T200000", NEW_YORK, "FREQ=WEEKLY;BYDAY=MO;COUNT=3"),
  ).toEqual([
    "2026-10-27T00:00:00.000Z",
    "2026-11-03T01:00:00.000Z",
    "2026-11-10T01:00:00.000Z",
  ]);
});

test("the next ten days from nine end at nine, whichever way the clock went", () => {
  const ends = (now: string, timeZone: string) =>
    bookableWindow(
      { rollingDays: 10 },
      0,
      timeZone,
      new Date(now),
    ).notAfter?.toISOString();
  expect(ends("2026-03-01T14:00:00Z", NEW_YORK)).toBe(
    "2026-03-11T13:00:00.000Z",
  );
  expect(ends("2026-10-25T13:00:00Z", NEW_YORK)).toBe(
    "2026-11-04T14:00:00.000Z",
  );
  expect(ends("2026-03-22T09:00:00Z", LONDON)).toBe("2026-04-01T08:00:00.000Z");
  // And the instance's horizon the same way.
  expect(
    bookableWindow(
      {},
      10,
      LONDON,
      new Date("2026-10-18T08:00:00Z"),
    ).notAfter?.toISOString(),
  ).toBe("2026-10-28T09:00:00.000Z");
});
