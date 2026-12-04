import { expect, test } from "bun:test";
import { type Schedule, isDue, lastDue } from "./workflow-schedule";

/**
 * Automations that run because it is Monday.
 *
 * The half of automation that covers what has *not* happened — a quote nobody
 * answered, a deal gone quiet, a renewal three weeks out. Nothing changes when
 * something fails to happen, so no event fires, and the follow-up that matters
 * most is the one nothing can trigger.
 */

const at = (iso: string) => new Date(iso);

const daily: Schedule = { every: "day", at: "09:00" };
const mondays: Schedule = { every: "week", at: "09:00", weekday: 1 };
const monthEnd: Schedule = { every: "month", at: "17:30", day: 31 };

test("a daily schedule is due at its time, and not before", () => {
  // 2026-09-11 is a Friday.
  expect(lastDue(daily, at("2026-09-11T09:30:00"))?.toISOString()).toBe(
    at("2026-09-11T09:00:00").toISOString(),
  );
  // Before nine, the most recent occurrence was yesterday.
  expect(lastDue(daily, at("2026-09-11T08:30:00"))?.toISOString()).toBe(
    at("2026-09-10T09:00:00").toISOString(),
  );
});

test("a weekly schedule lands on the day it names", () => {
  // Friday: the last Monday was the 7th.
  expect(lastDue(mondays, at("2026-09-11T12:00:00"))?.toISOString()).toBe(
    at("2026-09-07T09:00:00").toISOString(),
  );
  // On the Monday itself, before nine, it was the Monday before.
  expect(lastDue(mondays, at("2026-09-07T08:00:00"))?.toISOString()).toBe(
    at("2026-08-31T09:00:00").toISOString(),
  );
});

/**
 * "The 31st" in February is not a month to skip.
 *
 * A business that says month-end means month-end, and quietly doing nothing in
 * February, April, June, September and November is a rule that is wrong nearly
 * half the year.
 */
test("a month too short for the date runs on its last day", () => {
  expect(lastDue(monthEnd, at("2026-02-28T23:00:00"))?.toISOString()).toBe(
    at("2026-02-28T17:30:00").toISOString(),
  );
  expect(lastDue(monthEnd, at("2026-09-30T18:00:00"))?.toISOString()).toBe(
    at("2026-09-30T17:30:00").toISOString(),
  );
});

test("it is due when it has come round since it last ran", () => {
  const now = at("2026-09-11T09:05:00");
  expect(isDue(daily, null, now)).toBe(true);
  expect(isDue(daily, at("2026-09-10T09:00:00"), now)).toBe(true);
  expect(isDue(daily, at("2026-09-11T09:00:01"), now)).toBe(false);
});

/**
 * The property that makes it safe to ask every minute: the answer for a given
 * moment does not change, so a sweep running twice fires once.
 */
test("asking twice in the same minute does not fire twice", () => {
  const now = at("2026-09-11T09:05:00");
  let lastRun: Date | null = null;
  let fired = 0;
  for (let i = 0; i < 5; i++) {
    if (isDue(daily, lastRun, now)) {
      fired++;
      lastRun = now;
    }
  }
  expect(fired).toBe(1);
});

/**
 * A missed occurrence is not made up.
 *
 * An instance that was off all weekend comes back and runs Monday's chase, not
 * Saturday's and Sunday's as well — a business turning its server on after a
 * holiday and watching a fortnight of reminders go out at once is how somebody
 * decides never to use automations again.
 */
test("a week of being switched off produces one run, not seven", () => {
  const wasOff = at("2026-09-04T09:00:00");
  const backOn = at("2026-09-11T09:05:00");
  expect(isDue(daily, wasOff, backOn)).toBe(true);

  // And having run once, it is not due again until tomorrow.
  expect(isDue(daily, backOn, backOn)).toBe(false);
  expect(isDue(daily, backOn, at("2026-09-12T09:01:00"))).toBe(true);
});

test("a schedule with nonsense in it falls back rather than throwing", () => {
  const odd = { every: "day", at: "not a time" } as unknown as Schedule;
  expect(lastDue(odd, at("2026-09-11T12:00:00"))).not.toBeNull();
  expect(
    lastDue({ every: "never" } as unknown as Schedule, new Date()),
  ).toBeNull();
});

/**
 * Nine o'clock where the business is, not where its server is.
 *
 * A server rented in another country is the ordinary case for a business paying
 * for hosting. A Monday chase went out on Sunday evening for one whose instance
 * ran in Frankfurt, and nothing anywhere explained why.
 */
test("a schedule keeps the business's own clock, not the server's", () => {
  const nine: Schedule = { every: "day", at: "09:00" };

  // Half past one in the afternoon UTC is half past nine in New York, so this
  // morning's nine has been and gone there.
  const afterNineThere = new Date("2026-06-15T13:30:00Z");
  const due = lastDue(nine, afterNineThere, "America/New_York");
  expect(due?.toISOString()).toBe("2026-06-15T13:00:00.000Z");

  // Half past twelve UTC is half past eight there: today's has not come round,
  // so the most recent was yesterday's.
  const beforeNineThere = new Date("2026-06-15T12:30:00Z");
  expect(
    lastDue(nine, beforeNineThere, "America/New_York")?.toISOString(),
  ).toBe("2026-06-14T13:00:00.000Z");
});

/**
 * The case that made this necessary: it is already tomorrow on the server.
 *
 * Half past nine on Monday evening in New York is half past two on Tuesday
 * morning in London. A weekly rule set for Monday must be Monday *there*.
 */
test("a weekly schedule uses the day it is where the business is", () => {
  const mondays: Schedule = { every: "week", at: "09:00", weekday: 1 };
  // 2026-06-16T02:30Z is Tuesday in London, Monday evening in New York.
  const when = new Date("2026-06-16T02:30:00Z");

  // In New York, Monday's nine o'clock was thirteen and a half hours ago.
  expect(lastDue(mondays, when, "America/New_York")?.toISOString()).toBe(
    "2026-06-15T13:00:00.000Z",
  );
  // In London it is Tuesday, so the most recent Monday nine was yesterday
  // morning — a different moment, which is the whole point.
  expect(lastDue(mondays, when, "Europe/London")?.toISOString()).toBe(
    "2026-06-15T08:00:00.000Z",
  );
});

/** Month-end is month-end there, including the short ones. */
test("the last day of a month is the business's month", () => {
  const monthEnd: Schedule = { every: "month", at: "17:30", day: 31 };
  const march = new Date("2026-03-01T04:00:00Z");
  // Still February the 28th in New York at four in the morning UTC.
  expect(lastDue(monthEnd, march, "America/New_York")?.toISOString()).toBe(
    "2026-02-28T22:30:00.000Z",
  );
});

/** And with no timezone it behaves exactly as it always did. */
test("an instance that has set nothing uses the server's own clock", () => {
  const nine: Schedule = { every: "day", at: "09:00" };
  const when = new Date(2026, 5, 15, 12, 0);
  const due = lastDue(nine, when, null);
  expect(due?.getHours()).toBe(9);
  expect(due?.getDate()).toBe(15);
});

/**
 * The night the clocks change.
 *
 * Half past two does not happen in New York on 8 March 2026, and half past
 * one does not happen in London on 29 March. A rule set for either ran at the
 * moment the clock jumped past it in London and an hour *early* in New York —
 * at 01:30 EST, before the time it names. Both now run when the clock jumps.
 */
test("a time the clocks skip runs when they jump past it, never before", () => {
  const halfTwo: Schedule = { every: "day", at: "02:30" };
  // 03:30 EDT, the first moment after the gap at which half past two has gone.
  expect(
    lastDue(
      halfTwo,
      new Date("2026-03-08T12:00:00Z"),
      "America/New_York",
    )?.toISOString(),
  ).toBe("2026-03-08T07:30:00.000Z");
  // At 01:45 EST it has not come round yet.
  expect(
    isDue(
      halfTwo,
      new Date("2026-03-07T07:30:00Z"),
      new Date("2026-03-08T06:45:00Z"),
      "America/New_York",
    ),
  ).toBe(false);

  const halfOne: Schedule = { every: "day", at: "01:30" };
  expect(
    lastDue(
      halfOne,
      new Date("2026-03-29T12:00:00Z"),
      "Europe/London",
    )?.toISOString(),
  ).toBe("2026-03-29T01:30:00.000Z");
});

/** And a time that happens twice in the autumn runs once, a minute at a time. */
test("a time the clocks repeat runs once", () => {
  for (const [zone, at, from] of [
    ["America/New_York", "01:30", "2026-11-01T03:00:00Z"],
    ["Europe/London", "01:30", "2026-10-25T00:00:00Z"],
  ] as const) {
    const schedule: Schedule = { every: "day", at };
    // Yesterday's has run; the night ahead holds the repeated hour.
    let lastRunAt: Date | null = new Date(from);
    let fired = 0;
    for (let i = 0; i < 4 * 60; i++) {
      const now = new Date(Date.parse(from) + i * 60_000);
      if (isDue(schedule, lastRunAt, now, zone)) {
        fired++;
        lastRunAt = now;
      }
    }
    expect(fired).toBe(1);
  }
});

/** Every day across both changes, at nine on the clock each time. */
test("a daily schedule stays at nine through both clock changes", () => {
  const nine: Schedule = { every: "day", at: "09:00" };
  const seen = (iso: string) =>
    lastDue(nine, new Date(iso), "America/New_York")?.toISOString();
  expect(seen("2026-03-07T20:00:00Z")).toBe("2026-03-07T14:00:00.000Z");
  expect(seen("2026-03-08T20:00:00Z")).toBe("2026-03-08T13:00:00.000Z");
  expect(seen("2026-10-31T20:00:00Z")).toBe("2026-10-31T13:00:00.000Z");
  expect(seen("2026-11-01T20:00:00Z")).toBe("2026-11-01T14:00:00.000Z");
});
