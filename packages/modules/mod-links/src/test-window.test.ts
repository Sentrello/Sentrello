import { expect, test } from "bun:test";
import { running } from "./redirect";

/**
 * Whether an A/B test is on today.
 *
 * "Test runs from" and "Until" are both `type="date"` controls, so each end is a
 * day somebody picked, stored as midnight UTC because that is how a day is
 * stored. `running` compared them with the clock, so a test ending on the 15th
 * stopped at the first second of the 15th — its last day never ran — and one
 * starting on the 10th began on the evening of the 9th in New York.
 *
 * The expiry check in the same file was already written the right way, with the
 * reason beside it: a poster and a printed QR code dead a day early. The test
 * window was the half that never got it.
 *
 * `dates-are-days.test.ts` could not find this. It reads names, and
 * `testStartedAt` and `testEndsAt` are honest names for moments; the fault was
 * the day written into them.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** Only the three fields `running` reads. */
const link = (from: string | null, until: string | null) =>
  ({
    testStartedAt: from ? day(from) : null,
    testEndsAt: until ? day(until) : null,
  }) as Parameters<typeof running>[0];

test("a test runs on both ends of its window", () => {
  const window = link("2026-10-10", "2026-10-15");
  expect(running(window, day("2026-10-10"))).toBe(true);
  expect(running(window, day("2026-10-15"))).toBe(true);
  expect(running(window, day("2026-10-12"))).toBe(true);
});

test("and not on the days outside it", () => {
  const window = link("2026-10-10", "2026-10-15");
  expect(running(window, day("2026-10-09"))).toBe(false);
  expect(running(window, day("2026-10-16"))).toBe(false);
});

test("an open end runs for ever in that direction", () => {
  expect(running(link(null, "2026-10-15"), day("1999-01-01"))).toBe(true);
  expect(running(link("2026-10-10", null), day("2099-01-01"))).toBe(true);
  expect(running(link(null, null), day("2026-10-12"))).toBe(true);
});

/**
 * The day is the business's, which is the whole reason it is passed in.
 *
 * At eight in the evening on the 15th in New York the instant is already the 16th
 * in UTC. Handed the business's day, this answers about the shopkeeper's 15th —
 * and handed a day worked out from the server's clock it would not.
 */
test("the window is read against the day it is given, not an instant", () => {
  const window = link("2026-10-10", "2026-10-15");
  const utcWouldSay = day(
    new Date("2026-10-16T00:30:00.000Z").toISOString().slice(0, 10),
  );
  expect(running(window, utcWouldSay)).toBe(false);
  // The same moment, as New York's day.
  expect(running(window, day("2026-10-15"))).toBe(true);
});
