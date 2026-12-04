import { expect, test } from "bun:test";
import {
  type ReceiptDocument,
  renderReceiptText,
  taxSplitFor,
} from "./receipts";

/**
 * How a till writes a number, which is not how every till does.
 *
 * `en` for every receipt was the American way of writing a European figure:
 * a Berlin counter printed `€12.79` where Germany reads `12,79 €`, and a
 * Montreal one printed `CA$12.79` — the form you use when you are *not* in
 * Canada, on a slip handed to somebody who is.
 *
 * The seller's convention is the right one here and not merely the chosen
 * one: a receipt is printed at the business's own till, in its own country,
 * and filed by an inspector or an accountant who reads numbers that way.
 * The country is already on the document, because the tax rules needed it.
 */
const till = (country: string | null, currency: string): ReceiptDocument => ({
  number: "R-0001",
  kind: "sale",
  rehearsal: false,
  issuedAt: "2026-09-25T10:00:00.000Z",
  seller: {
    name: "A shop",
    address: null,
    taxId: null,
    taxIdLabel: null,
    country,
    region: null,
  },
  sale: {
    ticketNumber: "T-1",
    orderNumber: null,
    terminalId: null,
    servedBy: null,
    at: "2026-09-25T10:00:00.000Z",
  },
  currency,
  lines: [
    {
      name: "A thing",
      quantity: 1,
      unitPriceCents: 127997,
      netCents: 127997,
      taxCents: 0,
      grossCents: 127997,
      taxRatePpm: 0,
      modifiers: [],
    },
  ],
  subtotalCents: 127997,
  discountCents: 0,
  serviceCharge: null,
  compCents: 0,
  taxes: [],
  taxCents: 0,
  totalCents: 127997,
  dueCents: 0,
  roundingCents: 0,
  paidCents: 127997,
  payments: [{ method: "cash", amountCents: 127997 }],
  reverses: null,
  url: null,
  warnings: [],
});

const printed = (country: string | null, currency: string) =>
  renderReceiptText(till(country, currency))
    .split("\n")
    .find((line) => line.startsWith("Total")) ?? "";

test("each market reads its own money", () => {
  expect(printed("DE", "EUR")).toContain("1.279,97 €");
  expect(printed("CA", "CAD")).toContain("$1,279.97");
  expect(printed("GB", "GBP")).toContain("£1,279.97");
  expect(printed("US", "USD")).toContain("$1,279.97");
});

/** A till that has not been told where it stands keeps what it printed. */
test("no country is not a reason to change what a till prints", () => {
  expect(printed(null, "USD")).toContain("$1,279.97");
});

/**
 * `Intl` separates a symbol from its number with a non-breaking space, which
 * a thermal printer has no glyph for and an email client renders as `Â`. The
 * receipt is forty columns of plain text and wants an ordinary space.
 */
test("nothing printed carries a space a printer cannot set", () => {
  expect(renderReceiptText(till("DE", "EUR"))).not.toContain(" ");
  expect(renderReceiptText(till("FR", "EUR"))).not.toContain(" ");
});

/** A sale is dated by the clock on the shop's wall, not by UTC. */
test("an evening sale in New York prints that evening", () => {
  const evening = {
    ...till("US", "USD"),
    sale: { ...till("US", "USD").sale, at: "2026-09-26T00:30:00.000Z" },
    zone: "America/New_York",
  };
  const text = renderReceiptText(evening);
  expect(text).toContain("2026-09-25 20:30");
  expect(text).not.toContain("2026-09-26 00:30");
  // One issued before the zone was kept says which clock it used.
  expect(renderReceiptText(till("US", "USD"))).toContain(
    "2026-09-25 10:00 UTC",
  );
});

/**
 * A large sale's tax is printed whole, divided the way the books divide it.
 *
 * The rate's parts were shared out by an allocator that caps at the sum of
 * its weights — rates in millionths — so VAT of £2,400 printed as £2,000.00.
 */
test("a big sale's tax is printed in full, in the parts the books use", () => {
  const uk = taxSplitFor({ country: "GB", region: null }, 200_000, 240_000);
  expect(uk.map((s) => s.cents)).toEqual([240_000]);
  // GST and QST on a Montreal sale of about $12,000, and an awkward cent.
  const qc = taxSplitFor({ country: "CA", region: "QC" }, 149_750, 179_701);
  expect(qc.reduce((n, s) => n + s.cents, 0)).toBe(179_701);
  expect(qc.map((s) => s.part.ratePpm)).toEqual([50_000, 99_750]);
  expect(qc.map((s) => s.cents)).toEqual([60_000, 119_701]);
});
