import { expect, test } from "bun:test";
import { generateSlots, type SlotOptions } from "./slots";

/**
 * A lunch break, which the published page has always offered.
 *
 * The table holds several stretches a weekday and the slot generator loops
 * over them, so "nine to twelve and two to five" has always worked on the
 * server. The opening-hours screen held exactly one pair per day and threw
 * the rest away on every edit, so the only way to have a break was to build a
 * named schedule — which the page does not mention.
 *
 * Both halves are pinned here: the generator honours the gap, and the screen
 * can produce one.
 */
const MONDAY = "2026-06-01"; // a Monday

// A slot in the past is never offered, so a test on a fixed date needs a fixed
// clock as well — see the note in `slots.test.ts`.
const slotsOn = (options: SlotOptions) =>
  generateSlots({ now: new Date("2026-01-01T00:00:00Z"), ...options });

test("a day in two stretches is bookable in two stretches", () => {
  const slots = slotsOn({
    date: MONDAY,
    timeZone: "UTC",
    durationMinutes: 60,
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "12:00" },
      { weekday: 1, opensAt: "14:00", closesAt: "17:00" },
    ],
    busy: [],
    leadTimeMinutes: 0,
    notBefore: new Date("2026-01-01T00:00:00Z"),
  });

  const times = slots.map((s) => s.toISOString().slice(11, 16));
  expect(times).toEqual(["09:00", "10:00", "11:00", "14:00", "15:00", "16:00"]);

  // The break itself is the point: nothing is offered inside it, and nothing
  // straddles it either.
  expect(times).not.toContain("12:00");
  expect(times).not.toContain("13:00");
});

test("an appointment that would run through the break is not offered", () => {
  const slots = slotsOn({
    date: MONDAY,
    timeZone: "UTC",
    // Two hours. Without the gap this day would offer 09:00, 11:00 and
    // 13:00; with it, eleven o'clock would end at one and is not offered.
    durationMinutes: 120,
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "12:00" },
      { weekday: 1, opensAt: "14:00", closesAt: "17:00" },
    ],
    busy: [],
    leadTimeMinutes: 0,
    notBefore: new Date("2026-01-01T00:00:00Z"),
  });

  // The step defaults to the appointment's own length, so each stretch
  // offers what fits inside it and nothing that reaches past its end.
  const times = slots.map((s) => s.toISOString().slice(11, 16));
  expect(times).toEqual(["09:00", "14:00"]);
});

test("the opening-hours screen can put a break in a day", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

  /*
   * It kept one pair per weekday and rebuilt the day from it on every
   * keystroke, so a second stretch could not survive an edit even if
   * something else had written one.
   */
  expect(ui).toContain("const addStretch = (weekday: number)");
  expect(ui).toContain("add a break");
  // Every stretch of the day, rather than the first one found.
  expect(ui).toContain("hours\n      .filter((h) => h.weekday === weekday)");
  expect(ui).not.toContain("hours.find((h) => h.weekday === weekday)");
});
