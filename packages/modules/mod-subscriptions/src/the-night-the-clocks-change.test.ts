import { expect, test } from "bun:test";
import { datesOn } from "./dunning";

/**
 * "We'll try again in three days", across the night the clocks change.
 *
 * Three days of milliseconds from half past eleven at night, over the night
 * New York goes forward, is half past midnight four dates on: the letter
 * named the wrong day and the retry came a day late.
 */
test("a retry three days on is three dates on, at the same time of day", () => {
  // 23:30 on 5 March in New York, forward on the 8th.
  expect(
    datesOn(
      new Date("2026-03-06T04:30:00Z"),
      3,
      "America/New_York",
    ).toISOString(),
  ).toBe("2026-03-09T03:30:00.000Z");
  // 08:30 on 29 October, back on 1 November.
  expect(
    datesOn(
      new Date("2026-10-29T12:30:00Z"),
      3,
      "America/New_York",
    ).toISOString(),
  ).toBe("2026-11-01T13:30:00.000Z");
  // London, forward on 29 March and back on 25 October.
  expect(
    datesOn(new Date("2026-03-26T23:30:00Z"), 3, "Europe/London").toISOString(),
  ).toBe("2026-03-29T22:30:00.000Z");
  expect(
    datesOn(new Date("2026-10-22T07:30:00Z"), 3, "Europe/London").toISOString(),
  ).toBe("2026-10-25T08:30:00.000Z");
});
