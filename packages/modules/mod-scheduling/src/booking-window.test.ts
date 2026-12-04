import { expect, test } from "bun:test";
import { bookableWindow } from "./slots";

/**
 * How far ahead a booking page will go.
 *
 * `horizonDays` has sat in `scheduling_settings` since the module was written,
 * described as how far ahead the public page will offer, and nothing read it. A
 * service with no window of its own was therefore bookable indefinitely — the
 * month grid only draws the month it is asked for, so stepping forward five
 * years and taking a slot worked, and the POST agreed because it generated the
 * same unbounded list.
 */

const DENVER = "America/Denver";
const NOW = new Date("2026-08-14T18:00:00Z"); // noon in Denver

test("a service with no window of its own stops at the instance horizon", () => {
  const { notAfter } = bookableWindow({}, 60, DENVER, NOW);
  expect(notAfter?.toISOString()).toBe("2026-10-13T18:00:00.000Z");
});

test("the service's own rolling window wins over the horizon", () => {
  const { notAfter } = bookableWindow({ rollingDays: 7 }, 60, DENVER, NOW);
  expect(notAfter?.toISOString()).toBe("2026-08-21T18:00:00.000Z");
});

test("a horizon of nought means no bound, which is what nought has to mean", () => {
  // The column cannot be null, so an instance that genuinely wants no limit has
  // only this to say it with.
  expect(bookableWindow({}, 0, DENVER, NOW).notAfter).toBeUndefined();
});

/*
 * And the two dates are days.
 *
 * A window "ending on Friday the 21st" is a promise about the whole of that
 * Friday where the business is. `${day}T23:59:59Z` closed it at 17:59:59 on the
 * Friday afternoon in Denver, and left it open until 01:59 on the Saturday in
 * Berlin.
 */
test("a window ending on a date lasts to the end of that day where the business is", () => {
  const { notAfter } = bookableWindow(
    { windowEndsOn: "2026-08-21" },
    60,
    DENVER,
    NOW,
  );
  // Midnight Denver on the 22nd is 06:00 UTC, so the last instant is 05:59:59.999.
  expect(notAfter?.toISOString()).toBe("2026-08-22T05:59:59.999Z");
});

test("a window starting on a date starts that morning, not the evening before", () => {
  const { notBefore } = bookableWindow(
    { windowStartsOn: "2026-08-17" },
    60,
    DENVER,
    NOW,
  );
  expect(notBefore?.toISOString()).toBe("2026-08-17T06:00:00.000Z");
});

test("a day that loses an hour still ends where it ends", () => {
  // Denver springs forward on 8 March 2026, so the 8th is 23 hours long and the
  // 9th begins at 06:00 UTC rather than 07:00. A fixed "23:59:59Z" would have
  // closed this window at ten to five on the Sunday afternoon.
  const { notAfter } = bookableWindow(
    { windowEndsOn: "2026-03-08" },
    60,
    DENVER,
    NOW,
  );
  expect(notAfter?.toISOString()).toBe("2026-03-09T05:59:59.999Z");
});
