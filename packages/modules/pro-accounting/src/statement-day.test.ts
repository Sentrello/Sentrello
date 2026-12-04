import { expect, test } from "bun:test";
import { dayOrder, statementDay } from "./banking";

/**
 * A statement date is a day, read the way the statement wrote it.
 *
 * `new Date(raw)` stored "10/07/2026" as 06:00 on a server in Denver — a time,
 * not a day — and read every British 7 October as 10 July.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

test("every shape of date comes back as midnight UTC of its own day", () => {
  expect(statementDay("2026-10-07", true)).toEqual(day("2026-10-07"));
  expect(statementDay("2026-10-07T23:30:00Z", true)).toEqual(day("2026-10-07"));
  expect(statementDay("07/10/2026", true)).toEqual(day("2026-10-07"));
  expect(statementDay("10/07/2026", false)).toEqual(day("2026-10-07"));
  expect(statementDay("7.10.26", true)).toEqual(day("2026-10-07"));
  expect(statementDay("7 Oct 2026", true)).toEqual(day("2026-10-07"));
});

test("a day that does not exist is refused, not rolled into the next month", () => {
  expect(statementDay("31/02/2026", true)).toBeNull();
  expect(statementDay("2026-13-01", true)).toBeNull();
  expect(statementDay("not a date", true)).toBeNull();
  expect(statementDay("", true)).toBeNull();
});

test("the file decides the order, and the country only when it cannot", () => {
  // A 25 can only be a day.
  expect(dayOrder(["01/02/2026", "25/02/2026"], "US")).toBe(true);
  expect(dayOrder(["02/25/2026"], "GB")).toBe(false);
  // Nothing over twelve anywhere: the business's own convention.
  expect(dayOrder(["01/02/2026"], "US")).toBe(false);
  expect(dayOrder(["01/02/2026"], "GB")).toBe(true);
  expect(dayOrder(["01/02/2026"], "CA")).toBe(false);
  expect(dayOrder(["01/02/2026"], "FR")).toBe(true);
  // ISO needs no decision, and does not make one.
  expect(dayOrder(["2026-10-07"], "US")).toBe(false);
});

// With a time on it, the date fell through to `new Date`, which reads month
// first: a UK statement's 10 July went in as 7 October.
test("a date with a time keeps the file's day order", () => {
  expect(statementDay("10/07/2026 14:30", true)).toEqual(day("2026-07-10"));
  expect(statementDay("25/07/2026 09:00", true)).toEqual(day("2026-07-25"));
  expect(statementDay("10/07/2026 14:30", false)).toEqual(day("2026-10-07"));
});

test("a bare number is not a date", () => {
  expect(statementDay("45678", true)).toBeNull();
});
