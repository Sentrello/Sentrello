import { expect, test } from "bun:test";
import { parseIntervals, validDate, validTime } from "./schedules";

/**
 * A schedule decides when strangers can book somebody's time. Everything here
 * is about refusing what would otherwise be stored and quietly honoured — a
 * window that ends before it starts, two that overlap, a date that does not
 * exist.
 */

test("a time is 09:00 or it is nothing", () => {
  expect(validTime("09:00")).toBe("09:00");
  expect(validTime(" 23:59 ")).toBe("23:59");
  expect(validTime("24:00")).toBeNull();
  expect(validTime("9:00")).toBeNull();
  expect(validTime("09:60")).toBeNull();
  expect(validTime("nine")).toBeNull();
  expect(validTime(900)).toBeNull();
});

test("a date has to be one that exists", () => {
  expect(validDate("2026-12-24")).toBe("2026-12-24");
  // The 31st of February is a typo, and stored it would be a day nobody books.
  expect(validDate("2026-02-31")).toBeNull();
  expect(validDate("2026-13-01")).toBeNull();
  expect(validDate("24/12/2026")).toBeNull();
});

test("a lunch break is two windows, and they may not overlap", () => {
  const fine = parseIntervals([
    { weekday: 2, startsAt: "14:00", endsAt: "17:00" },
    { weekday: 2, startsAt: "09:00", endsAt: "12:00" },
  ]);
  expect(fine.error).toBeUndefined();
  // Sorted, so a day reads the way somebody would say it.
  expect(fine.intervals?.map((i) => i.startsAt)).toEqual(["09:00", "14:00"]);

  const overlapping = parseIntervals([
    { weekday: 2, startsAt: "09:00", endsAt: "12:00" },
    { weekday: 2, startsAt: "11:00", endsAt: "17:00" },
  ]);
  expect(overlapping.error).toBeTruthy();
});

test("the same times on different days are not an overlap", () => {
  const parsed = parseIntervals([
    { weekday: 1, startsAt: "09:00", endsAt: "17:00" },
    { weekday: 2, startsAt: "09:00", endsAt: "17:00" },
  ]);
  expect(parsed.error).toBeUndefined();
  expect(parsed.intervals).toHaveLength(2);
});

test("a window that ends before it starts is refused", () => {
  expect(
    parseIntervals([{ weekday: 3, startsAt: "17:00", endsAt: "09:00" }]).error,
  ).toBeTruthy();
  // And one with no length offers nothing at all.
  expect(
    parseIntervals([{ weekday: 3, startsAt: "09:00", endsAt: "09:00" }]).error,
  ).toBeTruthy();
});

test("a weekday is 0 to 6 and nothing else", () => {
  expect(
    parseIntervals([{ weekday: 7, startsAt: "09:00", endsAt: "17:00" }]).error,
  ).toBeTruthy();
  // A word is not a day at all, and is refused naming the field.
  expect(() =>
    parseIntervals([{ weekday: "Monday", startsAt: "09:00", endsAt: "17:00" }]),
  ).toThrow("weekday");
  // `Number([])` is 0, which was a Sunday nobody asked for.
  expect(() =>
    parseIntervals([{ weekday: [], startsAt: "09:00", endsAt: "17:00" }]),
  ).toThrow("weekday");
});

test("an empty week is a schedule that books nothing, which is allowed", () => {
  // Somebody setting one up types the name first.
  expect(parseIntervals([]).intervals).toEqual([]);
  expect(parseIntervals("not a list").error).toBeTruthy();
});
