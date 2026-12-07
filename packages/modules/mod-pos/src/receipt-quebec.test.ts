import { expect, test } from "bun:test";
import { type ReceiptDocument, renderReceiptText } from "./receipts";

/**
 * A Montreal counter sale: $100 before tax, GST and QST added at the end.
 * The receipt has to add up as printed, and carry both registrations.
 */
const montreal = (over: Partial<ReceiptDocument> = {}): ReceiptDocument => ({
  number: "R-0001",
  kind: "sale",
  rehearsal: false,
  issuedAt: "2026-12-07T15:00:00.000Z",
  seller: {
    name: "Charcuterie",
    address: null,
    taxId: "123456789RT0001",
    taxIdLabel: null,
    qstNumber: "1234567890TQ0001",
    country: "CA",
    region: "QC",
  },
  sale: {
    ticketNumber: "T-1",
    orderNumber: null,
    terminalId: null,
    servedBy: null,
    at: "2026-12-07T15:00:00.000Z",
  },
  currency: "CAD",
  lines: [
    {
      name: "Pâté",
      quantity: 1,
      unitPriceCents: 10_000,
      netCents: 10_000,
      taxCents: 1_498,
      grossCents: 11_498,
      taxRatePpm: 149_750,
      modifiers: [],
    },
  ],
  pricesIncludeTax: false,
  subtotalCents: 10_000,
  discountCents: 0,
  serviceCharge: null,
  compCents: 0,
  taxes: [
    { label: "GST", ratePpm: 50_000, netCents: 10_000, taxCents: 500 },
    { label: "QST", ratePpm: 99_750, netCents: 10_000, taxCents: 998 },
  ],
  taxCents: 1_498,
  totalCents: 11_498,
  dueCents: 0,
  roundingCents: 0,
  paidCents: 11_498,
  payments: [{ method: "cash", amountCents: 11_498 }],
  reverses: null,
  url: null,
  warnings: [],
  ...over,
});

test("a tax-exclusive till prints its lines before tax, as the subtotal is", () => {
  const text = renderReceiptText(montreal());
  const line = text.split("\n").find((l) => l.startsWith("1 x Pâté")) ?? "";
  expect(line).toContain("100.00");
  expect(line).not.toContain("114.98");
});

test("a tax-inclusive till still prints the price on the shelf", () => {
  const text = renderReceiptText(montreal({ pricesIncludeTax: true }));
  const line = text.split("\n").find((l) => l.startsWith("1 x Pâté")) ?? "";
  expect(line).toContain("114.98");
});

test("a Quebec receipt carries the GST/HST and the QST numbers, each named", () => {
  const text = renderReceiptText(montreal());
  expect(text).toContain("GST/HST: 123456789RT0001");
  expect(text).toContain("QST: 1234567890TQ0001");
});
