import { expect, test } from "bun:test";
import {
  generateSlots,
  overlaps,
  type SlotOptions,
  weekdayInZone,
  zonedTimeToUtc,
} from "./slots";

/*
 * A clock in the past, pinned.
 *
 * `generateSlots` never offers a slot before now — and until 5 October 2026 it
 * did, because the floor was only applied when a lead time was set. These tests
 * use fixed dates, which went past as the year went on, so without a pinned
 * clock they would start failing on a date nobody chose. Any test that wants the
 * real clock passes its own `now`, or calls `generateSlots` directly.
 */
const PINNED = new Date("2026-01-01T00:00:00Z");
const slotsOn = (options: SlotOptions) =>
  generateSlots({ now: PINNED, ...options });

const DENVER = "America/Denver";
const LONDON = "Europe/London";

const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({
  weekday,
  opensAt: "09:00",
  closesAt: "17:00",
}));

const localTimes = (slots: Date[], timeZone = DENVER) =>
  slots.map((s) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(s),
  );

test("a wall-clock time converts to the right UTC instant", () => {
  // Denver in August is UTC-6
  expect(zonedTimeToUtc("2026-08-14", "09:00", DENVER).toISOString()).toBe(
    "2026-08-14T15:00:00.000Z",
  );
  // and UTC-7 in winter
  expect(zonedTimeToUtc("2026-01-14", "09:00", DENVER).toISOString()).toBe(
    "2026-01-14T16:00:00.000Z",
  );
  expect(zonedTimeToUtc("2026-08-14", "09:00", "UTC").toISOString()).toBe(
    "2026-08-14T09:00:00.000Z",
  );
});

test("the day daylight saving starts still resolves", () => {
  // US DST begins 8 March 2026; 09:00 local is a real time either side
  const before = zonedTimeToUtc("2026-03-07", "09:00", DENVER);
  const after = zonedTimeToUtc("2026-03-09", "09:00", DENVER);
  expect(before.toISOString()).toBe("2026-03-07T16:00:00.000Z");
  expect(after.toISOString()).toBe("2026-03-09T15:00:00.000Z");
  // the same wall-clock time is a different instant either side of the change
  expect(after.getUTCHours()).not.toBe(before.getUTCHours());
});

test("weekday is the local weekday, not UTC's", () => {
  // 22:00 Denver on Friday is Saturday in UTC; the business is still open Friday
  expect(weekdayInZone("2026-08-14", DENVER)).toBe(5); // Friday
  expect(weekdayInZone("2026-08-15", DENVER)).toBe(6); // Saturday
  expect(weekdayInZone("2026-08-14", LONDON)).toBe(5);
});

test("slots fill opening hours and stop when the appointment no longer fits", () => {
  const slots = slotsOn({
    date: "2026-08-14", // Friday
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
  });
  expect(localTimes(slots)).toEqual([
    "09:00",
    "10:00",
    "11:00",
    "12:00",
    "13:00",
    "14:00",
    "15:00",
    "16:00",
  ]);
  // 16:00 is the last: a 17:00 start would run past closing
});

test("a closed day offers nothing", () => {
  const saturday = slotsOn({
    date: "2026-08-15",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
  });
  expect(saturday).toEqual([]);
});

test("an existing booking removes exactly the slots it blocks", () => {
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    busy: [
      {
        startsAt: new Date("2026-08-14T17:00:00Z"), // 11:00 Denver
        endsAt: new Date("2026-08-14T18:00:00Z"),
      },
    ],
  });
  expect(localTimes(slots)).not.toContain("11:00");
  expect(localTimes(slots)).toContain("10:00");
  expect(localTimes(slots)).toContain("12:00");
});

test("a booking that ends exactly when a slot starts does not block it", () => {
  // touching is not overlapping, or every business loses half its day
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    busy: [
      {
        startsAt: new Date("2026-08-14T15:00:00Z"), // 09:00–10:00 Denver
        endsAt: new Date("2026-08-14T16:00:00Z"),
      },
    ],
  });
  expect(localTimes(slots)).toContain("10:00");
  expect(localTimes(slots)).not.toContain("09:00");
});

test("a buffer blocks the slot after an appointment", () => {
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    bufferMinutes: 30,
    busy: [
      {
        startsAt: new Date("2026-08-14T16:30:00Z"), // 10:30 Denver
        endsAt: new Date("2026-08-14T17:00:00Z"),
      },
    ],
  });
  // the 10:00 slot plus its 30-minute buffer would run into 10:30
  expect(localTimes(slots)).not.toContain("10:00");
});

test("a step smaller than the duration gives overlapping start times", () => {
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: [{ weekday: 5, opensAt: "09:00", closesAt: "11:00" }],
    durationMinutes: 60,
    stepMinutes: 30,
  });
  expect(localTimes(slots)).toEqual(["09:00", "09:30", "10:00"]);
});

test("split hours skip the lunch break", () => {
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: [
      { weekday: 5, opensAt: "09:00", closesAt: "12:00" },
      { weekday: 5, opensAt: "13:00", closesAt: "16:00" },
    ],
    durationMinutes: 60,
  });
  expect(localTimes(slots)).toEqual([
    "09:00",
    "10:00",
    "11:00",
    "13:00",
    "14:00",
    "15:00",
  ]);
});

test("slots in the past are never offered", () => {
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    notBefore: new Date("2026-08-14T19:00:00Z"), // 13:00 Denver
  });
  expect(localTimes(slots)).toEqual(["13:00", "14:00", "15:00", "16:00"]);
});

test("lead time keeps someone from booking five minutes from now", () => {
  const soon = new Date(Date.now() + 30 * 60_000);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(
    soon,
  );
  const slots = generateSlots({
    date,
    timeZone: "UTC",
    hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      weekday,
      opensAt: "00:00",
      closesAt: "23:59",
    })),
    durationMinutes: 30,
    stepMinutes: 15,
    leadTimeMinutes: 120,
  });
  const tooSoon = slots.filter((s) => s.getTime() < Date.now() + 120 * 60_000);
  expect(tooSoon).toEqual([]);
});

test("a duration longer than the working day offers nothing", () => {
  expect(
    slotsOn({
      date: "2026-08-14",
      timeZone: DENVER,
      hours: weekdays,
      durationMinutes: 600,
    }),
  ).toEqual([]);
});

test("a zero or negative duration is not a booking", () => {
  for (const durationMinutes of [0, -30]) {
    expect(
      slotsOn({
        date: "2026-08-14",
        timeZone: DENVER,
        hours: weekdays,
        durationMinutes,
      }),
    ).toEqual([]);
  }
});

test("the same hours in a different timezone are different instants", () => {
  const denver = slotsOn({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
  });
  const london = slotsOn({
    date: "2026-08-14",
    timeZone: LONDON,
    hours: weekdays,
    durationMinutes: 60,
  });
  expect(denver[0]?.toISOString()).toBe("2026-08-14T15:00:00.000Z");
  expect(london[0]?.toISOString()).toBe("2026-08-14T08:00:00.000Z");
  // both are 09:00 to the business that set them
  expect(localTimes(denver, DENVER)[0]).toBe("09:00");
  expect(localTimes(london, LONDON)[0]).toBe("09:00");
});

test("overlap is exclusive at the boundaries", () => {
  const a = {
    startsAt: new Date("2026-08-14T10:00:00Z"),
    endsAt: new Date("2026-08-14T11:00:00Z"),
  };
  expect(
    overlaps(a, {
      startsAt: new Date("2026-08-14T11:00:00Z"),
      endsAt: new Date("2026-08-14T12:00:00Z"),
    }),
  ).toBe(false);
  expect(
    overlaps(a, {
      startsAt: new Date("2026-08-14T10:30:00Z"),
      endsAt: new Date("2026-08-14T11:30:00Z"),
    }),
  ).toBe(true);
  expect(
    overlaps(a, {
      startsAt: new Date("2026-08-14T09:00:00Z"),
      endsAt: new Date("2026-08-14T12:00:00Z"),
    }),
  ).toBe(true);
});

/**
 * A schedule that cannot say "not that day" is a schedule somebody edits twice
 * a year and forgets to put back.
 */
test("a date override closes a day the week says is open", () => {
  const closed = (override: {
    onDate: string;
    closed: boolean;
    startsAt?: string;
    endsAt?: string;
  }) =>
    slotsOn({
      date: "2026-12-24",
      timeZone: "America/Denver",
      hours: [{ weekday: 4, opensAt: "09:00", closesAt: "17:00" }],
      overrides: [override],
      durationMinutes: 60,
      notBefore: new Date("2026-01-01T00:00:00Z"),
    });

  expect(closed({ onDate: "2026-12-24", closed: true })).toHaveLength(0);

  // Closed with times still on it — somebody ticked the box without clearing
  // last year's hours. Closed is closed.
  expect(
    closed({
      onDate: "2026-12-24",
      closed: true,
      startsAt: "10:00",
      endsAt: "14:00",
    }),
  ).toHaveLength(0);
});

test("an override replaces the day's hours rather than adding to them", () => {
  // "We're open 10 till 2 that Saturday" is the whole answer for that date.
  const slots = slotsOn({
    date: "2026-12-19",
    timeZone: "America/Denver",
    hours: [{ weekday: 6, opensAt: "09:00", closesAt: "17:00" }],
    overrides: [
      {
        onDate: "2026-12-19",
        closed: false,
        startsAt: "10:00",
        endsAt: "14:00",
      },
    ],
    durationMinutes: 60,
    notBefore: new Date("2026-01-01T00:00:00Z"),
  });
  expect(slots).toHaveLength(4);
  expect(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Denver",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(slots[0]),
  ).toBe("10:00");
});

test("an override on another date changes nothing", () => {
  const slots = slotsOn({
    date: "2026-12-18",
    timeZone: "America/Denver",
    hours: [{ weekday: 5, opensAt: "09:00", closesAt: "12:00" }],
    overrides: [{ onDate: "2026-12-24", closed: true }],
    durationMinutes: 60,
    notBefore: new Date("2026-01-01T00:00:00Z"),
  });
  expect(slots).toHaveLength(3);
});

test("time needed before an appointment is not sold twice", () => {
  // A 10:00–11:00 job with half an hour of travel before the next one means
  // 11:00 cannot be offered: that half hour is inside the previous booking.
  const busy = [
    {
      startsAt: new Date("2026-08-14T16:00:00Z"), // 10:00 Denver
      endsAt: new Date("2026-08-14T17:00:00Z"), // 11:00 Denver
    },
  ];
  const shown = (bufferBeforeMinutes: number) =>
    slotsOn({
      date: "2026-08-14",
      timeZone: "America/Denver",
      hours: [{ weekday: 5, opensAt: "09:00", closesAt: "17:00" }],
      durationMinutes: 60,
      bufferBeforeMinutes,
      busy,
      notBefore: new Date("2026-01-01T00:00:00Z"),
    }).map((s) =>
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "America/Denver",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(s),
    );

  // Without it, straight after the previous job is fine.
  expect(shown(0)).toContain("11:00");
  // With it, that slot is gone — and 09:00 still stands, because the run-up to
  // it is only against the diary, not against opening time.
  expect(shown(30)).not.toContain("11:00");
  expect(shown(30)).toContain("09:00");
});

test("nothing is offered past the end of the booking window", () => {
  // A course that ends in March should not take bookings for April.
  const slots = slotsOn({
    date: "2026-08-14",
    timeZone: "America/Denver",
    hours: [{ weekday: 5, opensAt: "09:00", closesAt: "17:00" }],
    durationMinutes: 60,
    notBefore: new Date("2026-01-01T00:00:00Z"),
    notAfter: new Date("2026-08-14T17:00:00Z"), // 11:00 Denver
  });
  const times = slots.map((s) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Denver",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(s),
  );
  expect(times).toContain("11:00");
  expect(times).not.toContain("12:00");
});

/*
 * No notice is not no floor.
 *
 * "Book me right now" is a reasonable setting, and it was the one that opened
 * the door: the floor read `leadTimeMinutes > 0 ? Date.now() + … : 0`, so a
 * nought — or a negative, which the settings screen would take — made the
 * earliest bookable instant the epoch. Nothing else in `generateSlots` says
 * "not before now", so a public page showing last week offered last week, and
 * the POST that takes a booking generates the same list to check against.
 */
test("no notice still cannot book yesterday", () => {
  const slots = generateSlots({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    leadTimeMinutes: 0,
    now: new Date("2026-08-14T20:30:00Z"), // 14:30 Denver, mid-afternoon
  });
  // Nine, ten, eleven, noon and one have been and gone.
  expect(localTimes(slots)).toEqual(["15:00", "16:00"]);
});

test("a negative notice is not a licence to book the past", () => {
  const slots = generateSlots({
    date: "2026-08-14",
    timeZone: DENVER,
    hours: weekdays,
    durationMinutes: 60,
    leadTimeMinutes: -600,
    now: new Date("2026-08-14T20:30:00Z"),
  });
  expect(localTimes(slots)).toEqual(["15:00", "16:00"]);
});
