import { expect, test } from "bun:test";
import { lineTotals } from "@sentrello/db/money";
import {
  anyProblem,
  type Line,
  problem,
  read,
  readMoney,
  setNumberLocale,
  shown,
  toAmountInput,
  toCents,
  totals,
} from "./money";
import { setFormats, typedMoney } from "./ui";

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
  for (const bad of ["", "abc", "-", ".", "1e2", "5 dollars", "1.999"]) {
    expect(toCents(bad)).toBe(0);
  }
});

/**
 * Every form's reader is the strict one.
 *
 * `toCents` read a float, so "1,50" on an invoice line, a journal line or an
 * expense was 1, and "1,234.56" was 1. It reads what was typed now, in the
 * business's own notation, and `problem` says why when it cannot.
 */
test("the shared reader reads a decimal comma and a grouped amount", () => {
  expect(toCents("1,50")).toBe(150);
  expect(toCents("1,234.56")).toBe(123_456);
  expect(problem("1,50")).toBeUndefined();
  expect(problem("")).toBeUndefined();
  expect(problem("1e2")).toContain("figures only");
  expect(anyProblem("12.50", "", "1.999")).toContain("two decimal places");
  setNumberLocale("de-DE");
  try {
    expect(toCents("1.500")).toBe(150_000);
    expect(toCents("1,5")).toBe(150);
  } finally {
    setNumberLocale("en-US");
  }
});

test("a percentage, a quantity and a rate are read the same way, to their own decimals", () => {
  const value = (...args: Parameters<typeof read>) => {
    const got = read(...args);
    return "value" in got ? got.value : got.reason;
  };
  // Millionths: Quebec's 9.975%, with or without its sign, comma or point.
  expect(value("9.975", "percent")).toBe(99_750);
  expect(value("12,5 %", "percent")).toBe(125_000);
  // Hundredths of a percent where that is what is stored.
  expect(value("12,5%", "percent", 2)).toBe(1250);
  expect(String(value("12.345", "percent", 2))).toContain(
    "A percentage has at most two decimal places.",
  );
  expect(value("1,5", "quantity")).toBe(1500);
  expect(String(value("1.5", "quantity", 0))).toContain("a whole number");
  expect(String(value("six", "quantity"))).toContain(
    "A quantity is figures only",
  );
  expect(value("1.3625", "rate")).toBe(1_362_500);
  // What is put back in a box is read out of it as the same figure.
  for (const where of ["en-US", "de-DE", "fr-CA", "en-GB"]) {
    setNumberLocale(where);
    try {
      for (const [n, figure] of [
        [1234, "quantity"],
        [1_234_500, "quantity"],
        [99_750, "percent"],
        [123_456, "money"],
      ] as const) {
        expect(value(shown(n, figure), figure)).toBe(n);
      }
    } finally {
      setNumberLocale("en-US");
    }
  }
  // A sign that is not this figure's is not read past.
  expect(String(value("5%", "money"))).toContain("figures only");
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
    ["", "nothing here"],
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
  expect(String(cents("1,500", "de-DE"))).toContain("two ways");
  expect(cents("1.234.567,89", "de-DE")).toBe(123_456_789);
  expect(cents("1.50", "de-DE")).toBe(150);
  expect(String(cents("1,5x", "de-DE"))).toContain("Write it like 1.234,50.");
  // France groups with a space, so a lone point before three figures is
  // neither its decimal nor its grouping.
  expect(cents("1 234,50", "fr-FR")).toBe(123_450);
  expect(String(cents("1.500", "fr-FR"))).toContain("two ways");
});

/**
 * Quebec writes 1 234,56 in a country that writes 1,234.56.
 *
 * A Canadian business got `en-CA` whatever its province. On Quebec books
 * "1 234,56" was refused, "1,500" in a price box was fifteen hundred dollars,
 * and the QST typed as it is written, "9,975", was a rate of 9975% that only
 * the server refused, as "not a tax rate".
 */
test("a Quebec business types its numbers the way Quebec writes them", () => {
  const cents = (typed: string) => {
    const got = typedMoney(typed);
    return "cents" in got ? got.cents : got.reason;
  };
  try {
    setFormats({ countryCode: "CA", region: "QC" });
    expect(cents("1 234,56")).toBe(123_456);
    // The space Intl itself prints there, which is not the one on a keyboard.
    expect(cents("1\u00a0234,56")).toBe(123_456);
    expect(cents("1\u202f234,56")).toBe(123_456);
    expect(cents("1,50")).toBe(150);
    expect(cents("1500")).toBe(150_000);
    // An English invoice's way still reads: both marks, the later the decimal.
    expect(cents("1,234.56")).toBe(123_456);

    // A comma and three figures in a box of cents: both readings, said.
    const reason = String(cents("1,500"));
    expect(reason).toContain("two ways");
    expect(reason).toContain("1500");
    expect(reason).toContain("1,50");
    expect(reason).toMatch(/1\s500/);

    // In a box that keeps thousandths or a rate, it is the decimal it says.
    expect(read("1,500", "quantity")).toEqual({ value: 1500 });
    // The QST: 9.975% is 99,750 millionths, which is what a rate box sends.
    expect(read("9,975", "share")).toEqual({ value: 99_750 });
    expect(read("9,975 %", "share")).toEqual({ value: 99_750 });
    // And a stored figure goes back into its box the way it will be read.
    expect(shown(99_750, "share")).toBe("9,975");

    // The rest of Canada is as it was.
    setFormats({ countryCode: "CA", region: "ON" });
    expect(cents("1,500")).toBe(150_000);
    expect(String(cents("1 234,56"))).toContain("figures only");
    setFormats({ countryCode: "CA", region: "" });
    expect(cents("1,500")).toBe(150_000);
  } finally {
    setFormats({ countryCode: "", region: "" });
  }
});

/**
 * A figure with no meaning under nought is refused in its box.
 *
 * "-5" in a quantity, a discount, a price, a rate or a journal line read as
 * minus five, kept Save open, and was refused by the server after the click.
 */
test("a price, a count and a share refuse a minus, and a share stops at a hundred", () => {
  setNumberLocale("en-US");
  expect(problem("-5", "price")).toBe(
    "An amount cannot be less than nought here.",
  );
  expect(problem("-0.01", "price")).toContain("less than nought");
  expect(problem("-5", "units")).toBe(
    "A quantity cannot be less than nought here.",
  );
  expect(problem("-5", "share")).toBe(
    "A percentage cannot be less than nought here.",
  );
  expect(problem("150", "share")).toBe("A percentage is at most 100 here.");
  expect(problem("100.01", "share", 2)).toBe(
    "A percentage is at most 100 here.",
  );
  // Nought and the top are both answers.
  for (const [typed, figure] of [
    ["0", "price"],
    ["0", "units"],
    ["0", "share"],
    ["100", "share"],
    ["12.5%", "share"],
  ] as const) {
    expect(problem(typed, figure)).toBeUndefined();
  }
  // Where a minus is an answer, it still is: a deduction line, units taken
  // back.
  expect(read("-25.50", "money")).toEqual({ value: -2550 });
  expect(read("-0.5", "quantity")).toEqual({ value: -500 });
  // An unreadable box says that first, not something about its sign.
  expect(problem("-5 dollars", "price")).toContain("figures only");
});
