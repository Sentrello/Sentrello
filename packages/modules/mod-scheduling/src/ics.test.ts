import { expect, test } from "bun:test";
import { fold, icsDate, icsText, toCalendar } from "./ics";

const event = {
  id: "b1",
  startsAt: new Date("2027-03-12T15:00:00Z"),
  endsAt: new Date("2027-03-12T16:00:00Z"),
  summary: "Consultation — Dana Pike",
  status: "confirmed",
};

test("dates are basic-format UTC", () => {
  expect(icsDate(new Date("2027-03-12T15:00:00.000Z"))).toBe(
    "20270312T150000Z",
  );
});

test("separators in text are escaped, not left to split the field", () => {
  // an unescaped comma silently truncates the summary in most clients
  expect(icsText("Repair, service; done\\up")).toBe(
    "Repair\\, service\\; done\\\\up",
  );
  expect(icsText("line one\nline two")).toBe("line one\\nline two");
});

test("long lines are folded with a leading space", () => {
  const folded = fold(`SUMMARY:${"a".repeat(200)}`);
  const lines = folded.split("\r\n");
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) {
    expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  }
  for (const cont of lines.slice(1)) expect(cont.startsWith(" ")).toBe(true);
});

test("folding never splits a multi-byte character", () => {
  const folded = fold(`SUMMARY:${"é".repeat(100)}`);
  // if a character were split, decoding would produce a replacement character
  expect(folded).not.toContain("�");
  expect(folded.replace(/\r\n /g, "")).toBe(`SUMMARY:${"é".repeat(100)}`);
});

test("a calendar is well-formed and CRLF-terminated", () => {
  const ics = toCalendar([event], { name: "Bookings", timeZone: "UTC" });
  expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
  expect(ics.trimEnd().endsWith("END:VCALENDAR")).toBe(true);
  expect(ics).toContain("VERSION:2.0");
  expect(ics).toContain("BEGIN:VEVENT");
  expect(ics).toContain("DTSTART:20270312T150000Z");
  expect(ics).toContain("DTEND:20270312T160000Z");
  expect(ics).toContain("STATUS:CONFIRMED");
  expect(ics.includes("\n") && !ics.includes("\n\n")).toBe(true);
  // every line ends CRLF, which Outlook insists on
  for (const line of ics.split("\r\n").slice(0, -1)) {
    expect(line.endsWith("\n")).toBe(false);
  }
});

test("each event has a globally unique id", () => {
  const ics = toCalendar([event, { ...event, id: "b2" }], {
    name: "Bookings",
    timeZone: "UTC",
  });
  expect(ics).toContain("UID:b1@sentrello.local");
  expect(ics).toContain("UID:b2@sentrello.local");
});

test("a cancelled booking stays in the feed marked cancelled", () => {
  // removing it would leave it on the calendar of anyone who already synced
  const ics = toCalendar([{ ...event, status: "cancelled" }], {
    name: "Bookings",
    timeZone: "UTC",
  });
  expect(ics).toContain("STATUS:CANCELLED");
});

test("an empty calendar is still a valid calendar", () => {
  const ics = toCalendar([], { name: "Bookings", timeZone: "UTC" });
  expect(ics).toContain("BEGIN:VCALENDAR");
  expect(ics).not.toContain("BEGIN:VEVENT");
});
