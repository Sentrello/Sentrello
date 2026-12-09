import { expect, test } from "bun:test";
import {
  bpToPpm,
  canadianTaxNamed,
  documentTotals,
  earlyPaymentTerms,
  invoiceState,
  invoiceStatus,
  isOverdue,
  lineAmountCents,
  lineTotals,
  MoneyError,
  parseAmountToCents,
  percentFromPpm,
  printsFirst,
  quantityText,
} from "./money";

test("basis points convert to millionths without loss", () => {
  expect(bpToPpm(875)).toBe(87_500);
  expect(bpToPpm(0)).toBe(0);
  expect(bpToPpm(10_000)).toBe(1_000_000);
});

test("a millionths rate prints as an exact percentage", () => {
  expect(percentFromPpm(99_750)).toBe("9.975"); // Quebec's QST
  expect(percentFromPpm(88_750)).toBe("8.875"); // New York City
  expect(percentFromPpm(200_000)).toBe("20.00"); // and coarse rates as ever
  expect(percentFromPpm(50_000)).toBe("5.00");
  expect(percentFromPpm(0)).toBe("0.00");
  expect(percentFromPpm(21)).toBe("0.0021"); // all four places when needed
});

test("lineTotals sums integer cents with per-line tax", () => {
  const t = lineTotals([
    { quantity: 2, unitPrice: 5000, taxRateBp: 875 }, // 10000 net, 875 tax
    { quantity: 1, unitPrice: 2500, taxRateBp: 0 }, // 2500 net, 0 tax
  ]);
  expect(t).toEqual({ subtotal: 12500, tax: 875, total: 13375 });
});

test("an exact half cent on a fractional quantity rounds up, as it is", () => {
  // 1.15 hours at 52.50 is 6037.5 cents exactly. Divided first, 1.15 is
  // 1.1499999… in binary and the line came to 6037.
  const line = { quantity: 1.15, unitPrice: 5250, taxRatePpm: 99_750 };
  expect(lineTotals([line]).subtotal).toBe(6038);
  expect(documentTotals([line]).subtotal).toBe(6038);
  // The figure a page prints beside the line is the same one.
  expect(lineAmountCents(1150, 5250)).toBe(6038);
  // 0.07 × 3150 is 220.5: and the credit line rounds as far the other way.
  expect(lineAmountCents(70, 3150)).toBe(221);
  expect(lineAmountCents(70, -3150)).toBe(-221);
  // Past what a double holds exactly, worked in BigInt rather than guessed.
  expect(lineAmountCents(123_456_789, 98_765_437)).toBe(12_193_263_716_202);
});

test("tax rounds per line, not on the invoice total", () => {
  // 333 * 875bp = 29.1375 -> 29 per line; three lines = 87, not round(87.4125) = 87
  const perLine = lineTotals([
    { quantity: 1, unitPrice: 333, taxRateBp: 875 },
    { quantity: 1, unitPrice: 333, taxRateBp: 875 },
    { quantity: 1, unitPrice: 333, taxRateBp: 875 },
  ]);
  expect(perLine.tax).toBe(87);
  expect(perLine.total).toBe(1086);
});

test("every total is an integer number of cents", () => {
  const t = lineTotals([{ quantity: 3, unitPrice: 1999, taxRateBp: 725 }]);
  expect(Number.isInteger(t.subtotal)).toBe(true);
  expect(Number.isInteger(t.tax)).toBe(true);
  expect(Number.isInteger(t.total)).toBe(true);
  expect(t).toEqual({ subtotal: 5997, tax: 435, total: 6432 });
});

test("empty invoice totals zero", () => {
  expect(lineTotals([])).toEqual({ subtotal: 0, tax: 0, total: 0 });
});

test("invoiceStatus tracks open, partial, and paid", () => {
  expect(invoiceStatus(10000, 0)).toEqual({
    balanceDue: 10000,
    status: "open",
  });
  expect(invoiceStatus(10000, 2500)).toEqual({
    balanceDue: 7500,
    status: "partial",
  });
  expect(invoiceStatus(10000, 10000)).toEqual({
    balanceDue: 0,
    status: "paid",
  });
});

test("overpayment is paid, never negative status", () => {
  expect(invoiceStatus(10000, 12000)).toEqual({
    balanceDue: -2000,
    status: "paid",
  });
});

test("settled by credit alone reads credited, not paid", () => {
  expect(invoiceStatus(10000, 0, 10000)).toEqual({
    balanceDue: 0,
    status: "credited",
  });
});

test("part paid then credited for the rest reads paid", () => {
  // Money changed hands; the split is on the detail screen.
  expect(invoiceStatus(10000, 4000, 6000)).toEqual({
    balanceDue: 0,
    status: "paid",
  });
  // Either order of events lands on the same word.
  expect(invoiceStatus(10000, 6000, 4000).status).toBe("paid");
});

test("a partial credit still reads as outstanding, for the balance", () => {
  expect(invoiceStatus(10000, 0, 4000)).toEqual({
    balanceDue: 6000,
    status: "partial",
  });
  expect(invoiceStatus(10000, 3000, 4000)).toEqual({
    balanceDue: 3000,
    status: "partial",
  });
});

test("a zero-total invoice with no credits stays paid", () => {
  expect(invoiceStatus(0, 0)).toEqual({ balanceDue: 0, status: "paid" });
});

/**
 * The day a bill falls due, and the whole of it.
 *
 * Three places once read the instant differently — the portal `<`, the account
 * summary `<=`, the list's overdue tab `<=` again in SQL — and settling that
 * argument left all four agreeing on something still wrong: a due date is
 * stored as midnight UTC, so `dueDate < now` made an invoice late for the whole
 * of the day it was due. Pinned here, where the clock can be held still.
 */
test("a bill is due all day, and late the morning after", () => {
  const due = new Date("2026-09-17T00:00:00Z");
  expect(isOverdue(due, 10_000, due)).toBe(false);
  expect(isOverdue(due, 10_000, new Date(due.getTime() + 1))).toBe(false);
  expect(isOverdue(due, 10_000, new Date("2026-09-17T23:59:59Z"))).toBe(false);
  expect(isOverdue(due, 10_000, new Date("2026-09-18T00:00:00Z"))).toBe(true);
  // Nothing owed is never late, however long ago it was due.
  expect(isOverdue(due, 0, new Date("2026-09-30T00:00:00Z"))).toBe(false);
  expect(isOverdue(null, 10_000, due)).toBe(false);
});

/**
 * And the day is the business's own.
 *
 * Midnight UTC is eight in the evening in New York, so every American business
 * watched an invoice turn red on the evening of the day *before* it was due.
 * The timezone in Settings is what decides it; with none set the answer is UTC,
 * never the clock of whatever machine happens to be running the instance.
 */
test("late is decided where the business is, not where the server is", () => {
  const due = new Date("2026-09-17T00:00:00Z");
  const nineOnTheSeventeenth = new Date("2026-09-18T01:00:00Z");
  expect(isOverdue(due, 10_000, nineOnTheSeventeenth, "America/New_York")).toBe(
    false,
  );
  expect(isOverdue(due, 10_000, nineOnTheSeventeenth, "Europe/London")).toBe(
    true,
  );
  expect(isOverdue(due, 10_000, nineOnTheSeventeenth)).toBe(true);
  // And a business in Auckland, whose 18th starts first, is late first.
  expect(
    isOverdue(
      due,
      10_000,
      new Date("2026-09-17T12:30:00Z"),
      "Pacific/Auckland",
    ),
  ).toBe(true);
});

test("invoiceState reads a draft and a void off the column, and nothing else", () => {
  // Nobody was asked for a draft and a void was taken back: no amount of
  // payment arithmetic can discover that, so the column is the only witness.
  for (const status of ["draft", "void"] as const) {
    expect(
      invoiceState(
        { status, totalCents: 10_000, dueDate: new Date("2020-01-01") },
        0,
      ),
    ).toEqual({ balanceDue: 0, status, badge: status });
  }
});

test("invoiceState ignores a stored status that disagrees with the money", () => {
  const past = new Date("2020-01-01");
  // Settled, column never updated: the customer must not be told they owe it.
  expect(
    invoiceState({ status: "open", totalCents: 10_000, dueDate: past }, 10_000),
  ).toEqual({ balanceDue: 0, status: "paid", badge: "paid" });
  // The column says paid and nobody paid: the badge follows the money.
  expect(
    invoiceState({ status: "paid", totalCents: 10_000, dueDate: past }, 0),
  ).toEqual({ balanceDue: 10_000, status: "open", badge: "overdue" });
});

test("invoiceState counts the early-payment saving as debt given up", () => {
  // 2% off for paying inside ten days: 9,800 arrives and the invoice is
  // settled. Counting only the money left the saving outstanding for ever.
  expect(
    invoiceState(
      { status: "open", totalCents: 10_000, earlyDiscountTakenCents: 200 },
      9_800,
    ),
  ).toEqual({ balanceDue: 0, status: "paid", badge: "paid" });
});

test("invoiceState never tells a customer they owe a negative sum", () => {
  // Paid in full and then credited as well: the business holds their money,
  // which is not the same as the customer owing minus ten thousand.
  expect(
    invoiceState({ status: "paid", totalCents: 10_000 }, 10_000, 10_000),
  ).toEqual({ balanceDue: 0, status: "paid", badge: "paid" });
});

test("invoiceState words a part payment and a part credit the same way", () => {
  const soon = new Date(Date.now() + 86_400_000);
  expect(
    invoiceState({ status: "open", totalCents: 10_000, dueDate: soon }, 4_000)
      .badge,
  ).toBe("part paid");
  expect(
    invoiceState(
      { status: "open", totalCents: 10_000, dueDate: soon },
      0,
      4_000,
    ).badge,
  ).toBe("part paid");
  // Settled by credit alone: its own word, because nobody paid it.
  expect(
    invoiceState({ status: "open", totalCents: 10_000 }, 0, 10_000).badge,
  ).toBe("credited");
});

/**
 * Money arithmetic must not be able to produce a value that is not money.
 *
 * A line whose field names did not match — the shape a client gets wrong most
 * often — multiplied out to NaN, passed through the totals untouched, and
 * stopped only at Postgres, which answered with a 500 and a stack trace.
 */
test("a line with the wrong field names is rejected, not turned into NaN", () => {
  const wrong = [
    {
      description: "Consumer unit replacement",
      quantity: 1,
      unitPriceCents: 48500,
    },
  ] as unknown as Parameters<typeof lineTotals>[0];

  expect(() => lineTotals(wrong)).toThrow(MoneyError);
  expect(() => lineTotals(wrong)).toThrow(/unitPrice/);
});

test("every way a number can stop being one is refused", () => {
  const cases: [string, unknown][] = [
    ["a string price", { quantity: 1, unitPrice: "4850", taxRateBp: 0 }],
    ["a missing price", { quantity: 1, taxRateBp: 0 }],
    ["a null price", { quantity: 1, unitPrice: null, taxRateBp: 0 }],
    ["fractional cents", { quantity: 1, unitPrice: 48.5, taxRateBp: 0 }],
    [
      "an infinite price",
      { quantity: 1, unitPrice: Number.POSITIVE_INFINITY, taxRateBp: 0 },
    ],
    ["NaN quantity", { quantity: Number.NaN, unitPrice: 100, taxRateBp: 0 }],
    ["a string tax rate", { quantity: 1, unitPrice: 100, taxRateBp: "875" }],
  ];

  for (const [name, line] of cases) {
    expect(() =>
      lineTotals([line] as unknown as Parameters<typeof lineTotals>[0]),
    ).toThrow(MoneyError);
    // The message must name the line, so a five-line invoice is debuggable.
    try {
      lineTotals([line] as unknown as Parameters<typeof lineTotals>[0]);
    } catch (err) {
      expect((err as Error).message).toContain("line 1");
    }
    expect(name).toBeTruthy();
  }
});

test("the offending line is named, not just the first one", () => {
  expect(() =>
    lineTotals([
      { quantity: 1, unitPrice: 1000, taxRateBp: 0 },
      { quantity: 2, unitPrice: 2000, taxRateBp: 0 },
      { quantity: 1, unitPrice: "oops", taxRateBp: 0 },
    ] as unknown as Parameters<typeof lineTotals>[0]),
  ).toThrow(/line 3/);
});

test("a fractional quantity is allowed and lands on whole cents", () => {
  // 2.5 hours at $47.33 is 11832.5 cents before rounding — money must not
  // carry a half-cent into the ledger.
  const t = lineTotals([{ quantity: 2.5, unitPrice: 4733, taxRateBp: 0 }]);
  expect(t.subtotal).toBe(11833);
  expect(Number.isInteger(t.total)).toBe(true);
});

test("an omitted tax rate is nil tax, not a rejection", () => {
  const t = lineTotals([
    { quantity: 1, unitPrice: 5000 },
  ] as unknown as Parameters<typeof lineTotals>[0]);
  expect(t).toEqual({ subtotal: 5000, tax: 0, total: 5000 });
});

// ---------------------------------------------------------------------------
// Document totals: a discount, and the tax banded by rate
// ---------------------------------------------------------------------------

test("tax is charged on what is left after the discount, not before it", () => {
  // The order every tax authority expects. Taxing first and discounting after
  // overstates the tax, which is money the business hands over and cannot get
  // back — so it is worth a test that fails loudly if anybody reorders it.
  const lines = [{ quantity: 1, unitPrice: 10_000, taxRateBp: 2000 }];

  const undiscounted = documentTotals(lines);
  expect(undiscounted.tax).toBe(2000);

  const halfOff = documentTotals(lines, { type: "percent", value: 5000 });
  expect(halfOff.discount).toBe(5000);
  // 20% of 50.00, not of 100.00.
  expect(halfOff.tax).toBe(1000);
  expect(halfOff.total).toBe(6000);
});

test("the bands always add up to the tax on the document", () => {
  // The failure this catches: a discount apportioned by rounding leaves the
  // bands a cent short of the total, and a tax return built from the bands
  // disagrees with the invoice it came from.
  const lines = [
    { quantity: 1, unitPrice: 3333, taxRateBp: 2000 },
    { quantity: 1, unitPrice: 3333, taxRateBp: 2000 },
    { quantity: 1, unitPrice: 3334, taxRateBp: 500 },
  ];
  const totals = documentTotals(lines, { type: "amount", value: 1000 });

  const banded = totals.bands.reduce((sum, b) => sum + b.taxCents, 0);
  expect(banded).toBe(totals.tax);

  const taxable = totals.bands.reduce((sum, b) => sum + b.taxableCents, 0);
  expect(taxable).toBe(totals.subtotal - totals.discount);
});

test("lines at the same rate are one band, and different rates are not", () => {
  const totals = documentTotals([
    { quantity: 1, unitPrice: 1000, taxRateBp: 2000, taxName: "VAT 20%" },
    { quantity: 2, unitPrice: 1000, taxRateBp: 2000, taxName: "VAT 20%" },
    { quantity: 1, unitPrice: 1000, taxRateBp: 500, taxName: "Reduced" },
  ]);
  expect(totals.bands).toHaveLength(2);
  // Highest rate first, which is the order a tax summary reads in.
  expect(totals.bands[0]?.rateBp).toBe(2000);
  expect(totals.bands[0]?.taxableCents).toBe(3000);
  expect(totals.bands[1]?.taxableCents).toBe(1000);
});

test("a discount bigger than the document does not owe the customer money", () => {
  // A typo, not a refund. An invoice for a negative amount is a credit note,
  // and producing one by accident is worse than refusing.
  const totals = documentTotals(
    [{ quantity: 1, unitPrice: 5000, taxRateBp: 2000 }],
    { type: "amount", value: 999_999 },
  );
  expect(totals.discount).toBe(5000);
  expect(totals.total).toBe(0);
  expect(totals.tax).toBe(0);
});

test("a negative discount is refused rather than added on", () => {
  expect(() =>
    documentTotals([{ quantity: 1, unitPrice: 1000, taxRateBp: 0 }], {
      type: "amount",
      value: -500,
    }),
  ).toThrow(MoneyError);
});

test("a fractional quantity is billed at what it comes to", () => {
  // 1.5 hours at 66.67 is an ordinary line on a service invoice.
  const totals = documentTotals([
    { quantity: 1.5, unitPrice: 6667, taxRateBp: 2000 },
  ]);
  expect(totals.subtotal).toBe(10_001);
  expect(totals.tax).toBe(2000);
});

test("the zero-rated band is kept, not dropped", () => {
  // A zero-rated line still has to appear on a tax return — "we sold this and
  // charged no tax on it" is a statement, not an absence.
  const totals = documentTotals([
    { quantity: 1, unitPrice: 1000, taxRateBp: 0, categoryCode: "Z" },
    { quantity: 1, unitPrice: 1000, taxRateBp: 2000 },
  ]);
  expect(totals.bands).toHaveLength(2);
  const zero = totals.bands.find((b) => b.categoryCode === "Z");
  expect(zero?.taxableCents).toBe(1000);
  expect(zero?.taxCents).toBe(0);
});

/**
 * "Within 10 days" means the tenth day counts, all of it.
 *
 * Somebody paying at four in the afternoon on the last day has met the terms.
 * An invoice that says otherwise is one nobody trusts twice — and the bug is
 * invisible until a customer is refused on the day they were told.
 */
test("the early-payment window runs to the end of its last day", () => {
  const issue = new Date("2026-03-01T09:00:00.000Z");
  const offer = {
    type: "percent",
    value: 200,
    days: 10,
    issueDate: issue,
    totalCents: 100_000,
  };

  expect(
    earlyPaymentTerms(offer, new Date("2026-03-11T16:00:00.000Z")).open,
  ).toBe(true);
  expect(
    earlyPaymentTerms(offer, new Date("2026-03-12T00:30:00.000Z")).open,
  ).toBe(false);

  const terms = earlyPaymentTerms(offer, issue);
  expect(terms.savingCents).toBe(2_000);
  expect(terms.discountedTotalCents).toBe(98_000);
});

test("an offer larger than the invoice does not make the invoice owe money", () => {
  const terms = earlyPaymentTerms({
    type: "amount",
    value: 500_000,
    days: 5,
    issueDate: new Date("2026-03-01T00:00:00.000Z"),
    totalCents: 10_000,
  });
  expect(terms.savingCents).toBe(10_000);
  expect(terms.discountedTotalCents).toBe(0);
});

test("nothing offered is nothing owed differently", () => {
  const terms = earlyPaymentTerms({
    type: null,
    value: 0,
    days: null,
    issueDate: new Date("2026-03-01T00:00:00.000Z"),
    totalCents: 10_000,
  });
  expect(terms.deadline).toBeNull();
  expect(terms.discountedTotalCents).toBe(10_000);
  expect(terms.open).toBe(false);
});

/**
 * The two implementations of one calculation must not drift apart.
 *
 * `lineTotals` and `documentTotals` both work out a net per line as
 * `round(quantity × unitPrice)` and tax as `round(net × rateBp / 10000)`. With
 * no discount, `documentTotals` is doing exactly what `lineTotals` does with
 * banding on top, so the two must agree to the penny.
 *
 * Each was already covered on its own: removing the rounding from either one
 * fails a test. Neither covered the thing that actually goes wrong with two
 * copies of a calculation — somebody changes one. A quote priced through one
 * and invoiced through the other would then differ by pennies, which is the
 * kind of discrepancy a customer finds and an accountant cannot explain.
 *
 * Swept rather than sampled: the interesting cases are fractional quantities
 * and rates that do not divide evenly, and picking three by hand is how the
 * fourth gets missed.
 */
test("both ways of totalling a document agree, to the penny", () => {
  const quantities = [1, 2, 3, 0.5, 1.5, 2.25, 7, 0.333];
  const prices = [1, 99, 100, 333, 1234, 99_999, 7];
  const rates = [0, 500, 1750, 2000, 2350, 875];

  let checked = 0;
  for (const quantity of quantities) {
    for (const unitPrice of prices) {
      for (const taxRateBp of rates) {
        const lines = [
          { quantity, unitPrice, taxRateBp },
          // A second line at a different rate, because banding is where the
          // two could diverge and a single-line document would never show it.
          {
            quantity: 1,
            unitPrice: 1999,
            taxRateBp: rates[0] === taxRateBp ? 2000 : 0,
          },
        ];

        const one = lineTotals(lines);
        const other = documentTotals(lines, null);

        expect(other.subtotal, `subtotal for ${quantity}×${unitPrice}`).toBe(
          one.subtotal,
        );
        expect(
          other.tax,
          `tax for ${quantity}×${unitPrice} @ ${taxRateBp}`,
        ).toBe(one.tax);
        expect(other.total).toBe(one.total);
        checked += 1;
      }
    }
  }

  // A sweep that swept nothing passes every assertion above it.
  expect(checked).toBeGreaterThan(300);
});

test("amounts arrive in more shapes than one", () => {
  expect(parseAmountToCents("1,250.00")).toBe(125_000);
  expect(parseAmountToCents("(15.00)")).toBe(-1_500);
  expect(parseAmountToCents("-15.00")).toBe(-1_500);
  expect(parseAmountToCents("£1.234,56")).toBe(123_456);
  expect(parseAmountToCents("1,234")).toBe(123_400);
  expect(parseAmountToCents("$99")).toBe(9_900);
  expect(parseAmountToCents("not a number")).toBeNull();
  expect(parseAmountToCents("")).toBeNull();
});

// Only a leading hyphen counted, so these came in as money received.
test("money out is money out wherever the minus is", () => {
  for (const text of [
    "12.50-",
    "12,50-",
    "€-12,50",
    "$-12.50",
    "\u221212.50",
  ]) {
    expect(parseAmountToCents(text), text).toBe(-1_250);
  }
});

// Read as thousands, "1.2345" was $12,345.00 and "0.125" was $125.00.
test("an amount finer than a cent is refused, not multiplied", () => {
  expect(parseAmountToCents("1.2345")).toBeNull();
  expect(parseAmountToCents("0.125")).toBeNull();
  expect(parseAmountToCents("1.234.567")).toBe(123_456_700);
  expect(parseAmountToCents("12.345,6")).toBe(1_234_560);
});

/**
 * More than one tax on a line.
 *
 * Canada is why this exists: GST and a provincial PST are two distinct taxes
 * on the same line, filed to two different authorities, and a combined rate
 * loses the split the filings need. Each tax is computed and rounded on the
 * line it was charged on — the same rule the single-tax path has always used.
 */
test("a Canadian line carries GST and PST as two taxes, to the cent", () => {
  const totals = documentTotals([
    {
      quantity: 1,
      unitPrice: 10_000,
      taxRateBp: 0,
      taxes: [
        { taxDefinitionId: "gst", name: "GST 5%", rateBp: 500 },
        {
          taxDefinitionId: "pst",
          name: "PST 7% (British Columbia)",
          rateBp: 700,
        },
      ],
    },
    {
      quantity: 1,
      unitPrice: 5_000,
      taxRateBp: 0,
      taxes: [{ taxDefinitionId: "gst", name: "GST 5%", rateBp: 500 }],
    },
  ]);

  // 100.00 × 5% + 100.00 × 7% + 50.00 × 5% = 5.00 + 7.00 + 2.50
  expect(totals.tax).toBe(1450);
  expect(totals.total).toBe(16_450);

  // The split the filings need: one band per definition, each whole.
  const gst = totals.bands.find((b) => b.taxDefinitionId === "gst");
  const pst = totals.bands.find((b) => b.taxDefinitionId === "pst");
  expect(gst?.taxableCents).toBe(15_000);
  expect(gst?.taxCents).toBe(750);
  expect(pst?.taxableCents).toBe(10_000);
  expect(pst?.taxCents).toBe(700);
});

test("a Quebec line carries GST and QST at Revenu Québec's exact rate", () => {
  // QST is 9.975% — 99,750 millionths, a figure basis points cannot say.
  const totals = documentTotals([
    {
      quantity: 1,
      unitPrice: 8_765,
      taxRateBp: 0,
      taxes: [
        { taxDefinitionId: "gst", name: "GST 5%", ratePpm: 50_000 },
        { taxDefinitionId: "qst", name: "QST 9.975%", ratePpm: 99_750 },
      ],
    },
  ]);
  // 87.65 × 5% = 4.3825 → 4.38; 87.65 × 9.975% = 8.7430875 → 8.74
  expect(totals.tax).toBe(438 + 874);
  expect(totals.total).toBe(8_765 + 1_312);
  const qst = totals.bands.find((b) => b.taxDefinitionId === "qst");
  expect(qst?.ratePpm).toBe(99_750);
  for (const band of totals.bands) {
    expect(Number.isInteger(band.taxCents)).toBe(true);
  }
});

test("a realistic Quebec invoice at exactly 9.975% totals to the cent", () => {
  // Three ordinary lines, GST 5% + QST 9.975% on each, rounded per line.
  const taxes = [
    { taxDefinitionId: "gst", name: "GST 5%", ratePpm: 50_000 },
    { taxDefinitionId: "qst", name: "QST 9.975%", ratePpm: 99_750 },
  ];
  const totals = documentTotals([
    { quantity: 3, unitPrice: 12_500, taxRateBp: 0, taxes }, // 375.00
    { quantity: 1.5, unitPrice: 8_000, taxRateBp: 0, taxes }, // 120.00
    { quantity: 2, unitPrice: 999, taxRateBp: 0, taxes }, // 19.98
  ]);
  expect(totals.subtotal).toBe(37_500 + 12_000 + 1_998);
  // GST per line: 1875 + 600 + 99.9→100. QST per line:
  // 37500×9.975% = 3740.625 → 3741; 12000×9.975% = 1197; 1998×9.975% = 199.3005 → 199.
  expect(totals.bands.find((b) => b.taxDefinitionId === "gst")?.taxCents).toBe(
    1_875 + 600 + 100,
  );
  expect(totals.bands.find((b) => b.taxDefinitionId === "qst")?.taxCents).toBe(
    3_741 + 1_197 + 199,
  );
  expect(totals.tax).toBe(2_575 + 5_137);
  expect(totals.total).toBe(51_498 + 7_712);
});

test("a basis-point rate totals exactly as its millionths equivalent", () => {
  // The migration guarantee: rate_ppm is backfilled as rate_bp × 100, so a
  // document written in basis points must read back to the identical cent.
  const inBp = documentTotals(
    [
      { quantity: 3, unitPrice: 3_333, taxRateBp: 875 },
      { quantity: 1, unitPrice: 19_999, taxRateBp: 2_000 },
    ],
    { type: "percent", value: 500 },
  );
  const inPpm = documentTotals(
    [
      { quantity: 3, unitPrice: 3_333, taxRatePpm: 87_500 },
      { quantity: 1, unitPrice: 19_999, taxRatePpm: 200_000 },
    ],
    { type: "percent", value: 500 },
  );
  expect(inPpm).toEqual(inBp);
});

test("each tax rounds per line, on the line it was charged on", () => {
  // Three 3.33 lines at GST 5%: 16.65 rounds to 17 on each line, so the
  // document owes 51 — not 50, which is what rounding a 9.99 subtotal gives.
  // Rounding per line is what the single-tax path has always done, and the
  // second tax on a line follows the same rule independently.
  const line = {
    quantity: 1,
    unitPrice: 333,
    taxRateBp: 0,
    taxes: [
      { taxDefinitionId: "gst", name: "GST", rateBp: 500 },
      { taxDefinitionId: "pst", name: "PST", rateBp: 700 },
    ],
  };
  const totals = documentTotals([line, line, line]);
  expect(totals.bands.find((b) => b.taxDefinitionId === "gst")?.taxCents).toBe(
    17 * 3,
  );
  expect(totals.bands.find((b) => b.taxDefinitionId === "pst")?.taxCents).toBe(
    23 * 3,
  );
  expect(totals.tax).toBe(51 + 69);
});

test("a compound tax is charged on the net plus the taxes before it", () => {
  const totals = documentTotals([
    {
      quantity: 1,
      unitPrice: 10_000,
      taxRateBp: 0,
      taxes: [
        { taxDefinitionId: "a", name: "First 5%", rateBp: 500 },
        {
          taxDefinitionId: "b",
          name: "Stacked 10%",
          rateBp: 1000,
          compound: true,
        },
      ],
    },
  ]);
  // 5% of 100.00 = 5.00; the compound 10% is charged on 105.00 = 10.50.
  expect(totals.tax).toBe(500 + 1050);
  const stacked = totals.bands.find((b) => b.taxDefinitionId === "b");
  expect(stacked?.taxableCents).toBe(10_500);
  expect(stacked?.taxCents).toBe(1050);
});

test("a discount reaches every tax on the line, not just the first", () => {
  const totals = documentTotals(
    [
      {
        quantity: 1,
        unitPrice: 10_000,
        taxRateBp: 0,
        taxes: [
          { taxDefinitionId: "gst", name: "GST 5%", rateBp: 500 },
          { taxDefinitionId: "pst", name: "PST 7%", rateBp: 700 },
        ],
      },
    ],
    { type: "percent", value: 1000 },
  );
  // Both taxes on 90.00, not 100.00.
  expect(totals.discount).toBe(1000);
  expect(totals.tax).toBe(450 + 630);
  expect(totals.total).toBe(9_000 + 1_080);
});

test("a one-entry taxes list totals exactly as the same line written the old way", () => {
  // The migration guarantee: every document written before a line could carry
  // two taxes keeps totalling to the cent as it always has, because a single
  // tax follows the identical arithmetic whichever way it is spelled.
  const oldWay = documentTotals(
    [
      {
        quantity: 1.5,
        unitPrice: 6_667,
        taxRateBp: 875,
        taxDefinitionId: "t1",
      },
      { quantity: 1, unitPrice: 3_333, taxRateBp: 0 },
    ],
    { type: "amount", value: 500 },
  );
  const newWay = documentTotals(
    [
      {
        quantity: 1.5,
        unitPrice: 6_667,
        taxRateBp: 0,
        taxes: [{ taxDefinitionId: "t1", rateBp: 875 }],
      },
      { quantity: 1, unitPrice: 3_333, taxRateBp: 0 },
    ],
    { type: "amount", value: 500 },
  );
  expect(newWay.subtotal).toBe(oldWay.subtotal);
  expect(newWay.tax).toBe(oldWay.tax);
  expect(newWay.total).toBe(oldWay.total);
  expect(newWay.bands).toEqual(oldWay.bands);
});

test("a multi-tax line's bands still add up to the document's tax", () => {
  const totals = documentTotals(
    [
      {
        quantity: 2.5,
        unitPrice: 1_999,
        taxRateBp: 0,
        taxes: [
          { taxDefinitionId: "gst", name: "GST 5%", rateBp: 500 },
          { taxDefinitionId: "pst", name: "PST 7%", rateBp: 700 },
        ],
      },
      {
        quantity: 1,
        unitPrice: 3_333,
        taxRateBp: 500,
        taxDefinitionId: "gst",
        taxName: "GST 5%",
      },
    ],
    { type: "amount", value: 750 },
  );
  const banded = totals.bands.reduce((sum, b) => sum + b.taxCents, 0);
  expect(banded).toBe(totals.tax);
});

test("an unreadable rate inside a taxes list names the line and is refused", () => {
  expect(() =>
    documentTotals([
      {
        quantity: 1,
        unitPrice: 1_000,
        taxRateBp: 0,
        taxes: [{ rateBp: 8.75 as number }],
      },
    ]),
  ).toThrow(MoneyError);
});

/*
 * Tax-inclusive pricing — the way the UK and the EU quote.
 *
 * A price list says £120 and the VAT is already inside it. Everything below
 * checks the same property from a different angle: **the total is the figure
 * that was quoted, to the cent**, and the net plus the tax is that figure.
 * Inclusive tax is where rounding bugs turn into a customer holding a receipt
 * that disagrees with the invoice.
 */

test("a gross price that does not divide evenly still totals the gross", () => {
  // £120.00 inc. 20% VAT. 120 ÷ 1.2 is exact, so take one that is not:
  // £100.00 inc. 20% is 83.333… net. The net must be 8333 and the VAT 1667,
  // because 8333 + 1667 is 10000 and nothing else is.
  const t = documentTotals(
    [{ quantity: 1, unitPrice: 10_000, taxRatePpm: 200_000 }],
    null,
    { pricesIncludeTax: true },
  );
  expect(t.subtotal).toBe(8_333);
  expect(t.tax).toBe(1_667);
  expect(t.total).toBe(10_000);
  expect(t.bands[0]?.taxableCents).toBe(8_333);
  expect(t.bands[0]?.taxCents).toBe(1_667);
});

test("the round trip: £120 inc. VAT is quoted, £120 is owed", () => {
  const t = documentTotals(
    [{ quantity: 1, unitPrice: 12_000, taxRatePpm: 200_000 }],
    null,
    { pricesIncludeTax: true },
  );
  expect(t).toMatchObject({ subtotal: 10_000, tax: 2_000, total: 12_000 });
});

test("line rounding and total rounding disagree, and the lines win", () => {
  /*
   * Three lines at £9.99 inc. 20% VAT.
   *
   * Per line: 999 × 200000 ÷ 1200000 = 166.5 → 167 (half away from zero), net
   * 832. Three lines: net 2496, VAT 501, total 2997.
   *
   * Rounding the document instead: 2997 × 0.2 ÷ 1.2 = 499.5 → 500, which is a
   * penny short of what the three lines actually charge. The customer's three
   * receipts add up to 501, so 501 is the honest figure and the one the tax
   * summary has to report.
   */
  const t = documentTotals(
    [
      { quantity: 1, unitPrice: 999, taxRatePpm: 200_000 },
      { quantity: 1, unitPrice: 999, taxRatePpm: 200_000 },
      { quantity: 1, unitPrice: 999, taxRatePpm: 200_000 },
    ],
    null,
    { pricesIncludeTax: true },
  );
  expect(t.tax).toBe(501);
  expect(t.subtotal).toBe(2_496);
  expect(t.total).toBe(2_997);
  // And the total is still exactly what the three quoted prices came to.
  expect(t.total).toBe(999 * 3);
});

test("each of the four markets' rates backs out of a gross price exactly", () => {
  // One row per rate: what it is, the gross quoted, and the net and tax that
  // must come out of it. Every one of these is a real published rate.
  const markets: [string, number, number, number, number][] = [
    // US sales tax, New York City, 8.875% — the reason rates are millionths.
    ["NYC sales tax 8.875%", 88_750, 10_000, 9_185, 815],
    // Canada: GST 5%, HST 13% (Ontario), PST 7% (BC), QST 9.975% (Quebec).
    ["GST 5%", 50_000, 10_000, 9_524, 476],
    ["HST 13%", 130_000, 10_000, 8_850, 1_150],
    ["PST 7%", 70_000, 10_000, 9_346, 654],
    ["QST 9.975%", 99_750, 10_000, 9_093, 907],
    // UK VAT, standard and the 5% reduced rate.
    ["UK VAT 20%", 200_000, 12_000, 10_000, 2_000],
    ["UK VAT 5%", 50_000, 9_999, 9_523, 476],
    // EU: Ireland 23%, Germany 19%.
    ["IE VAT 23%", 230_000, 10_000, 8_130, 1_870],
    ["DE VAT 19%", 190_000, 11_900, 10_000, 1_900],
  ];

  for (const [name, ratePpm, gross, net, tax] of markets) {
    const t = documentTotals(
      [{ quantity: 1, unitPrice: gross, taxRatePpm: ratePpm }],
      null,
      { pricesIncludeTax: true },
    );
    expect(`${name}: ${t.subtotal}/${t.tax}/${t.total}`).toBe(
      `${name}: ${net}/${tax}/${gross}`,
    );
  }
});

test("two Canadian taxes come out of one gross price together", () => {
  /*
   * Quebec quotes GST 5% and QST 9.975% on the same line. A gross of $114.98
   * holds a net of $100 plus $5 plus $9.98 — the two taxes come out against
   * their combined 14.975%, not one after the other, or the second would be
   * taken out of a figure the first had already shrunk.
   */
  const t = documentTotals(
    [
      {
        quantity: 1,
        unitPrice: 11_498,
        taxes: [
          { name: "GST", ratePpm: 50_000 },
          { name: "QST", ratePpm: 99_750 },
        ],
      },
    ],
    null,
    { pricesIncludeTax: true },
  );
  expect(t.subtotal).toBe(10_000);
  expect(t.tax).toBe(1_498);
  expect(t.total).toBe(11_498);
  const gst = t.bands.find((b) => b.name === "GST");
  const qst = t.bands.find((b) => b.name === "QST");
  expect(gst?.taxCents).toBe(500);
  expect(qst?.taxCents).toBe(998);
  // Each is charged on the net, which is what each return will ask for.
  expect(gst?.taxableCents).toBe(10_000);
  expect(qst?.taxableCents).toBe(10_000);
});

test("a compound tax comes out in the reverse of the order it went on", () => {
  // Net 10000, GST 5% → 500, then a compound 10% on 10500 → 1050. Gross 11550.
  const exclusive = documentTotals([
    {
      quantity: 1,
      unitPrice: 10_000,
      taxes: [
        { name: "GST", ratePpm: 50_000 },
        { name: "PST", ratePpm: 100_000, compound: true },
      ],
    },
  ]);
  expect(exclusive.total).toBe(11_550);

  const inclusive = documentTotals(
    [
      {
        quantity: 1,
        unitPrice: 11_550,
        taxes: [
          { name: "GST", ratePpm: 50_000 },
          { name: "PST", ratePpm: 100_000, compound: true },
        ],
      },
    ],
    null,
    { pricesIncludeTax: true },
  );
  // The exact inverse: the same net, the same two taxes, the same total.
  expect(inclusive.subtotal).toBe(10_000);
  expect(inclusive.total).toBe(11_550);
  expect(inclusive.bands.map((b) => b.taxCents).sort((a, b) => a - b)).toEqual([
    500, 1_050,
  ]);
});

test("a discount off a gross-quoted invoice comes off what is paid", () => {
  /*
   * £10 off a £120 inc-VAT invoice: the customer pays £110, not £110 plus
   * VAT on the £10 they did not pay. The document states it net — £8.33 of
   * goods relieved and £1.67 of VAT not charged — and the three figures add
   * up, which is the property a printed invoice lives or dies by.
   */
  const t = documentTotals(
    [{ quantity: 1, unitPrice: 12_000, taxRatePpm: 200_000 }],
    { type: "amount", value: 1_000 },
    { pricesIncludeTax: true },
  );
  expect(t.total).toBe(11_000);
  expect(t.subtotal - t.discount + t.tax).toBe(t.total);
  expect(t.discount).toBe(833);
  expect(t.tax).toBe(1_833);
});

test("net-quoted documents are untouched by any of this", () => {
  // The same lines with the flag off must total exactly what they always did.
  const lines = [
    { quantity: 3, unitPrice: 999, taxRatePpm: 200_000 },
    { quantity: 1, unitPrice: 12_345, taxRatePpm: 99_750 },
  ];
  expect(documentTotals(lines, { type: "percent", value: 500 })).toEqual(
    documentTotals(lines, { type: "percent", value: 500 }, {}),
  );
  const t = documentTotals(lines);
  expect(t.subtotal).toBe(2_997 + 12_345);
  expect(t.total).toBe(t.subtotal + t.tax);
});

test("the multi-line gross invoice a UK business would actually send", () => {
  /*
   * Three lines quoted gross, one of them zero-rated, and a 5% code on the
   * whole thing. What must hold is only ever the same two sentences: the
   * total is what the quoted prices come to after the code, and subtotal
   * minus discount plus tax equals it.
   */
  const t = documentTotals(
    [
      {
        quantity: 2,
        unitPrice: 4_999,
        taxRatePpm: 200_000,
        taxName: "VAT 20%",
      },
      { quantity: 1, unitPrice: 1_750, taxRatePpm: 0, taxName: "Zero rated" },
      { quantity: 3, unitPrice: 333, taxRatePpm: 200_000, taxName: "VAT 20%" },
    ],
    { type: "percent", value: 500 },
    { pricesIncludeTax: true },
  );
  const quoted = 2 * 4_999 + 1_750 + 3 * 333;
  expect(t.total).toBe(quoted - Math.round((quoted * 500) / 10_000));
  expect(t.subtotal - t.discount + t.tax).toBe(t.total);
  // The bands add up to the tax, and the zero-rated line contributes none.
  expect(t.bands.reduce((sum, b) => sum + b.taxCents, 0)).toBe(t.tax);
  expect(t.bands.find((b) => b.ratePpm === 0)?.taxCents).toBe(0);
});

/**
 * The federal tax prints above the provincial one.
 *
 * Bands were ordered by rate alone, so an invoice read QST 9.975% then GST
 * 5% while the till receipt for the same sale read GST first.
 */
test("a country's tax is banded above a province's, then by rate", () => {
  const { bands } = documentTotals([
    {
      quantity: 1,
      unitPrice: 10_000,
      taxes: [
        { name: "QST", ratePpm: 99_750, jurisdiction: "CA-QC" },
        { name: "GST", ratePpm: 50_000, jurisdiction: "CA" },
      ],
    },
    {
      quantity: 1,
      unitPrice: 10_000,
      taxes: [{ name: "Reduced", ratePpm: 20_000 }],
    },
  ]);
  expect(bands.map((b) => b.name)).toEqual(["GST", "QST", "Reduced"]);
});

/**
 * A rate with no jurisdiction is placed by its name, in either language.
 *
 * "TPS 5 %" and "TVQ 9,975 %", both typed by hand with the box left blank,
 * were ordered by rate, so the provincial tax printed first.
 */
test("a blank rate named for the federal tax is banded first", () => {
  const order = (names: string[]) =>
    documentTotals([
      {
        quantity: 1,
        unitPrice: 10_000,
        taxes: names.map((name) => ({
          name,
          ratePpm: /TVQ|QST|PST/.test(name) ? 99_750 : 50_000,
        })),
      },
    ]).bands.map((b) => b.name);
  expect(order(["TPS 5 %", "TVQ 9,975 %"])).toEqual(["TPS 5 %", "TVQ 9,975 %"]);
  expect(order(["QST", "GST"])).toEqual(["GST", "QST"]);
  // A name that only contains the letters is not the tax.
  expect(printsFirst({ name: "Angst levy" })).toBe(false);
  expect(printsFirst({ name: "TVH 13 %" })).toBe(true);
  // A jurisdiction, where there is one, is what decides.
  expect(printsFirst({ name: "GST", jurisdiction: "CA-QC" })).toBe(false);
  expect(canadianTaxNamed("tvq 9,975 %")).toBe("QST");
  expect(canadianTaxNamed("Sales tax")).toBeUndefined();
});

test("a quantity prints to as many decimals as it has, up to three", () => {
  // It printed to two: 1.234 at 1,000.00 read "1.23" beside 1,234.00.
  expect(quantityText(1234)).toBe("1.234");
  expect(quantityText(1500)).toBe("1.5");
  expect(quantityText(2000)).toBe("2");
  expect(quantityText(1)).toBe("0.001");
  expect(quantityText(-500)).toBe("-0.5");
  // In the notation of the money beside it.
  expect(quantityText(1234, "de-DE")).toBe("1,234");
  expect(quantityText(1_234_500, "en-GB")).toBe("1,234.5");
});
