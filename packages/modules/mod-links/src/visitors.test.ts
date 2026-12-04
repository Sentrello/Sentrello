import { expect, test } from "bun:test";
import { clientAddress, windowOf } from "./visitors";

/**
 * How long the same person stays the same person.
 *
 * A daily salt made a returning customer a new visitor every morning, which is
 * useless for a campaign that runs for a fortnight. The window is the
 * business's choice, and this is the arithmetic behind it.
 */

const day = (n: number) => new Date(n * 86_400_000);

/**
 * Windows are aligned to multiples of their own length, not to whenever the
 * first click happened.
 *
 * Which is what makes them stable: the boundary is a property of the calendar
 * and the setting, so two instances of this code, or the same one after a
 * restart, always agree about which window a moment is in.
 */
test("a window holds still for as many days as it was given", () => {
  const start = 990; // 33 × 30, so a window begins here.
  const first = windowOf(day(start), 30);
  for (let i = 0; i < 30; i += 1) {
    expect(windowOf(day(start + i), 30)).toBe(first);
  }
  expect(windowOf(day(start + 30), 30)).not.toBe(first);
});

test("a shorter window rotates sooner", () => {
  // A day apart is a different window at one day, and the same at thirty.
  expect(windowOf(day(1000), 1)).not.toBe(windowOf(day(1001), 1));
  expect(windowOf(day(1000), 30)).toBe(windowOf(day(1001), 30));
  // And a year apart is a different one however long the window.
  expect(windowOf(day(1000), 365)).not.toBe(windowOf(day(1400), 365));
});

/**
 * The boundary is the same for everybody who asks.
 *
 * Two clicks a millisecond apart must not land in different windows because
 * one of them was computed from a slightly later clock — that would make the
 * same visitor two people at midnight, every time.
 */
test("the window is a function of the day, not of the moment", () => {
  const morning = new Date("2026-05-14T00:00:01Z");
  const night = new Date("2026-05-14T23:59:59Z");
  expect(windowOf(morning, 30)).toBe(windowOf(night, 30));
});

/**
 * Which end of the forwarded chain is the real caller.
 *
 * nginx sets `X-Forwarded-For` with `$proxy_add_x_forwarded_for`, which
 * *appends* `$remote_addr` to whatever arrived — so on this deployment the
 * left-most entry is text the caller chose and the right-most is the one the
 * proxy added. This took the left-most, which is the usual advice and is
 * wrong for a proxy that appends rather than replaces.
 *
 * No security consequence and a real product one: every unique-visitor count
 * and every country on the places report was keyed on a value anybody could
 * set per request. A fresh one each time makes one visitor a thousand; a fixed
 * one makes a thousand visitors one.
 */
test("the caller's address is the one the proxy added, not the one it was sent", () => {
  // A caller claiming to be somewhere else, with nginx appending the truth.
  expect(
    clientAddress(
      new Headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7" }),
    ),
  ).toBe("198.51.100.7");

  // `x-real-ip` comes from $remote_addr and replaces anything sent, so it wins
  // outright — including over a forged chain.
  expect(
    clientAddress(
      new Headers({
        "x-forwarded-for": "203.0.113.9",
        "x-real-ip": "198.51.100.7",
      }),
    ),
  ).toBe("198.51.100.7");

  // One hop and no claim is the ordinary case.
  expect(
    clientAddress(new Headers({ "x-forwarded-for": "198.51.100.7" })),
  ).toBe("198.51.100.7");

  // Nothing in front of the instance: counted by browser string alone, which
  // is worse and honest.
  expect(clientAddress(new Headers())).toBeNull();
});
