import { expect, test } from "bun:test";
import { lineTotals } from "@sentrello/db/money";
import { type Line, readMoney, toAmountInput, toCents, totals } from "./money";

const line = (over: Partial<Line> = {}): Line => ({
  description: "Work",
  quantity: 1,
  unitPrice: 10_000,
  taxRateBp: 0,
  ...over,
});

test("an amount typed by a person becomes integer cents", () => {
  expect(toCents("12.50")).toBe(1250);
  expect(toCents("0.01")).toBe(1);
  expect(toCents("1000")).toBe(100_000);
  // the classic float: 19.99 * 100 is 1998.9999... in binary
  expect(toCents("19.99")).toBe(1999);
});

test("nonsense in the box is zero, never NaN", () => {
  for (const bad of ["", "abc", "-", "."]) expect(toCents(bad)).toBe(0);
});

test("cents round-trip back into the box", () => {
  expect(toAmountInput(1250)).toBe("12.5");
  expect(toCents(toAmountInput(1999))).toBe(1999);
  expect(toAmountInput(0)).toBe(""); // an empty box, not "0"
});

test("tax is worked out per line, in basis points", () => {
  // 8.75% of $100.00 is $8.75
  const t = totals([line({ taxRateBp: 875 })]);
  expect(t.subtotal).toBe(10_000);
  expect(t.tax).toBe(875);
  expect(t.total).toBe(10_875);
});

test("the browser agrees with the server, to the cent", () => {
  // This is the whole point of the file: a customer must never be shown a
  // total the invoice then disagrees with.
  const lines = [
    line({ quantity: 3, unitPrice: 3333, taxRateBp: 875 }),
    line({ quantity: 1, unitPrice: 199, taxRateBp: 2000 }),
    line({ quantity: 7, unitPrice: 1, taxRateBp: 1 }),
  ];
  const mine = totals(lines);
  const theirs = lineTotals(
    lines.map((l) => ({
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      taxRateBp: l.taxRateBp,
    })),
  );
  expect(mine).toEqual(theirs);
});

test("no lines is zero, not NaN", () => {
  expect(totals([])).toEqual({ subtotal: 0, tax: 0, total: 0 });
});

/**
 * The strict reader, for a box whose figure becomes a document.
 *
 * Each of the refused ones here was accepted by the credit note dialog as
 * some other amount: one dollar, two dollars, one dollar, a hundred, five.
 */
test("a typed amount is read exactly, or refused with a reason", () => {
  const cents = (typed: string, locale?: string) => {
    const read = readMoney(typed, locale);
    return "cents" in read ? read.cents : read.reason;
  };
  expect(cents("12.50")).toBe(1250);
  expect(cents("19.99")).toBe(1999);
  expect(cents("0.01")).toBe(1);
  expect(cents(".5")).toBe(50);
  expect(cents("1000")).toBe(100_000);
  expect(cents("1,234.56")).toBe(123_456);
  expect(cents("1,234,567.89")).toBe(123_456_789);
  expect(cents("1,500")).toBe(150_000);
  expect(cents("-5")).toBe(-500);
  // A comma that cannot be a thousands separator is a decimal one.
  expect(cents("1,50")).toBe(150);
  expect(cents("12,5")).toBe(1250);
  expect(cents("1.234,56")).toBe(123_456);

  for (const [typed, why] of [
    ["1.999", "at most two decimal places"],
    ["1e2", "figures only"],
    ["5 dollars", "figures only"],
    ["$5", "figures only"],
    ["1,2345", "could be read two ways"],
    ["1,23,456", "could be read two ways"],
    ["0,500", "could be read two ways"],
    ["1.2.3", "one decimal separator"],
    ["12.", "nothing after the decimal separator"],
    ["", "no amount"],
    [",", "nothing after the decimal separator"],
  ] as const) {
    expect(String(cents(typed))).toContain(why);
    // And how to write it, in this country's own figures.
    expect(String(cents(typed))).toContain("Write it like 1,234.50.");
  }
});

test("a comma and a point are read the way the business's country writes them", () => {
  const cents = (typed: string, locale: string) => {
    const read = readMoney(typed, locale);
    return "cents" in read ? read.cents : read.reason;
  };
  // Fifteen hundred in Berlin, refused in Boston; and the other way round.
  expect(cents("1.500", "de-DE")).toBe(150_000);
  expect(String(cents("1.500", "en-US"))).toContain("two decimal places");
  expect(cents("1,500", "en-US")).toBe(150_000);
  expect(String(cents("1,500", "de-DE"))).toContain("two decimal places");
  expect(cents("1.234.567,89", "de-DE")).toBe(123_456_789);
  expect(cents("1.50", "de-DE")).toBe(150);
  expect(String(cents("1,5x", "de-DE"))).toContain("Write it like 1.234,50.");
  // France groups with a space, so a lone point before three figures is
  // neither its decimal nor its grouping.
  expect(cents("1 234,50", "fr-FR")).toBe(123_450);
  expect(String(cents("1.500", "fr-FR"))).toContain("two ways");
});
