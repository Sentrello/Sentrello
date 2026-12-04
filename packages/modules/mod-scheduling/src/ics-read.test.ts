import { expect, test } from "bun:test";
import { durationMs, field, icsToDate, parseBusy, unfold } from "./ics-read";

/**
 * This is the half that stops a double booking: a person's own diary, read
 * from the calendar they already use. Everything here is about what real
 * exports contain — folded lines, three date formats, repeating events, and
 * entries that look busy and are not.
 */

const window = {
  from: new Date("2027-03-01T00:00:00Z"),
  to: new Date("2027-04-30T00:00:00Z"),
};

const calendar = (body: string) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}\r\nEND:VCALENDAR\r\n`;

test("a wrapped line is one field again", () => {
  // Outlook wraps at 75 characters, and read line by line the second half is
  // a field name nobody recognises.
  const lines = unfold("DTSTART;TZID=Europe/Lon\r\n don:20270312T090000");
  expect(lines).toEqual(["DTSTART;TZID=Europe/London:20270312T090000"]);
});

test("a field is a name, its parameters and a value", () => {
  const parsed = field("DTSTART;TZID=Europe/London:20270312T090000");
  expect(parsed?.name).toBe("DTSTART");
  expect(parsed?.params.TZID).toBe("Europe/London");
  expect(parsed?.value).toBe("20270312T090000");
  expect(field("no colon here")).toBeNull();
});

test("the three date formats all become instants", () => {
  expect(icsToDate("20270312T090000Z")?.toISOString()).toBe(
    "2027-03-12T09:00:00.000Z",
  );
  // A local time in a named zone: March in London is still GMT.
  expect(
    icsToDate("20270312T090000", { TZID: "Europe/London" })?.toISOString(),
  ).toBe("2027-03-12T09:00:00.000Z");
  // And in a zone that has already changed by then.
  expect(
    icsToDate("20270612T090000", { TZID: "Europe/London" })?.toISOString(),
  ).toBe("2027-06-12T08:00:00.000Z");
  // An all-day event is a day, from midnight where the calendar is.
  expect(icsToDate("20270312", { TZID: "America/Denver" })?.toISOString()).toBe(
    "2027-03-12T07:00:00.000Z",
  );
  expect(icsToDate("nonsense")).toBeNull();
});

test("an unknown timezone blocks the hour rather than dropping the event", () => {
  // An hour out is better than an hour sold twice.
  expect(
    icsToDate("20270312T090000", { TZID: "Mars/Olympus" })?.toISOString(),
  ).toBe("2027-03-12T09:00:00.000Z");
});

test("one plain event is one busy block", () => {
  const busy = parseBusy(
    calendar(
      "BEGIN:VEVENT\r\nDTSTART:20270312T090000Z\r\nDTEND:20270312T100000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT",
    ),
    window,
  );
  expect(busy).toHaveLength(1);
  expect(busy[0]?.startsAt.toISOString()).toBe("2027-03-12T09:00:00.000Z");
  expect(busy[0]?.endsAt.toISOString()).toBe("2027-03-12T10:00:00.000Z");
});

test("what is marked free, or cancelled, blocks nothing", () => {
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270312T090000Z",
        "DTEND:20270312T100000Z",
        "TRANSP:TRANSPARENT",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "DTSTART:20270312T110000Z",
        "DTEND:20270312T120000Z",
        "STATUS:CANCELLED",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy).toHaveLength(0);
});

test("a duration is honoured when there is no end", () => {
  const busy = parseBusy(
    calendar(
      "BEGIN:VEVENT\r\nDTSTART:20270312T090000Z\r\nDURATION:PT90M\r\nEND:VEVENT",
    ),
    window,
  );
  expect(
    (busy[0]?.endsAt.getTime() ?? 0) - (busy[0]?.startsAt.getTime() ?? 0),
  ).toBe(90 * 60_000);
  expect(durationMs("PT1H30M")).toBe(90 * 60_000);
  expect(durationMs("P1D")).toBe(24 * 3600_000);
  expect(durationMs("rubbish")).toBe(3600_000);
});

test("a weekly standing meeting blocks every week it falls in", () => {
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270305T090000Z",
        "DTEND:20270305T093000Z",
        "RRULE:FREQ=WEEKLY;COUNT=4",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy.map((b) => b.startsAt.toISOString().slice(0, 10))).toEqual([
    "2027-03-05",
    "2027-03-12",
    "2027-03-19",
    "2027-03-26",
  ]);
});

test("a date somebody deleted from a series is free again", () => {
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270305T090000Z",
        "DTEND:20270305T093000Z",
        "RRULE:FREQ=WEEKLY;COUNT=3",
        "EXDATE:20270312T090000Z",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy.map((b) => b.startsAt.toISOString().slice(0, 10))).toEqual([
    "2027-03-05",
    "2027-03-19",
  ]);
});

test("UNTIL stops it, and the window stops it sooner", () => {
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270305T090000Z",
        "DTEND:20270305T093000Z",
        "RRULE:FREQ=WEEKLY;UNTIL=20270320T000000Z",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy).toHaveLength(3);

  // Five years of a daily standup, asked about one month.
  const daily = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20200101T090000Z",
        "DTEND:20200101T091500Z",
        "RRULE:FREQ=DAILY",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    {
      from: new Date("2027-03-01T00:00:00Z"),
      to: new Date("2027-03-08T00:00:00Z"),
    },
  );
  expect(daily.length).toBeGreaterThan(0);
  expect(daily.length).toBeLessThan(10);
});

test("a repeat nobody here understands still blocks its own hour", () => {
  // Dropping it sells an hour the person is busy; blocking the whole window
  // loses a week of bookings to one misread line.
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270312T090000Z",
        "DTEND:20270312T100000Z",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2FR",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy).toHaveLength(1);
  expect(busy[0]?.startsAt.toISOString()).toBe("2027-03-12T09:00:00.000Z");
});

test("nothing in the window is nothing at all", () => {
  const busy = parseBusy(
    calendar(
      "BEGIN:VEVENT\r\nDTSTART:20250312T090000Z\r\nDTEND:20250312T100000Z\r\nEND:VEVENT",
    ),
    window,
  );
  expect(busy).toHaveLength(0);
});

test("rubbish is not events", () => {
  expect(parseBusy("", window)).toEqual([]);
  expect(parseBusy("<html>404 Not Found</html>", window)).toEqual([]);
});

test("a long-running daily event is found in a window years later", () => {
  // The dangerous failure this guards: iterating from 2020 hits a loop guard
  // and returns nothing, which reads as "they are free".
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20200101T090000Z",
        "DTEND:20200101T093000Z",
        "RRULE:FREQ=DAILY",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    {
      from: new Date("2027-03-01T00:00:00Z"),
      to: new Date("2027-03-04T00:00:00Z"),
    },
  );
  expect(busy.map((b) => b.startsAt.toISOString().slice(0, 10))).toEqual([
    "2027-03-01",
    "2027-03-02",
    "2027-03-03",
  ]);
});

test("occurrences before the window still count against COUNT", () => {
  // Twelve weekly sessions that began in January are finished by March; a
  // window in March must find none of them.
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20270108T090000Z",
        "DTEND:20270108T093000Z",
        "RRULE:FREQ=WEEKLY;COUNT=4",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    window,
  );
  expect(busy).toHaveLength(0);
});

test("a monthly review is found without walking every day", () => {
  const busy = parseBusy(
    calendar(
      [
        "BEGIN:VEVENT",
        "DTSTART:20240131T140000Z",
        "DTEND:20240131T150000Z",
        "RRULE:FREQ=MONTHLY",
        "END:VEVENT",
      ].join("\r\n"),
    ),
    // To the end of April rather than to its last midnight: an event at two in
    // the afternoon on the 30th is after `2027-04-30T00:00`.
    { from: window.from, to: new Date("2027-05-01T00:00:00Z") },
  );
  // March and April, and the 31st clamps in a month that has thirty days —
  // then goes back to the 31st, rather than staying on the shorter day.
  expect(busy.map((b) => b.startsAt.toISOString().slice(0, 10))).toEqual([
    "2027-03-31",
    "2027-04-30",
  ]);
});
