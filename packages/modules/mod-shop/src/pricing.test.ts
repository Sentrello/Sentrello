import { expect, test } from "bun:test";
import {
  discountAmount,
  orderTotals,
  ratesFor,
  spread,
  taxOf,
} from "./pricing";

/**
 * The arithmetic a shop is judged on.
 *
 * Every number here is one somebody could hold a receipt up against.
 */

test("tax on top and tax inside are different sums", () => {
  // $100 at 8.75%, US-style: the customer pays $108.75.
  expect(taxOf(10_000, 87_500, false)).toBe(875);
  // £100 including 20% VAT: the tax inside it is £16.67, not £20.
  expect(taxOf(10_000, 200_000, true)).toBe(1667);
  expect(taxOf(10_000, 0, false)).toBe(0);
  expect(taxOf(0, 200_000, true)).toBe(0);
});

test("a three-decimal rate is charged exactly, not at the nearest basis point", () => {
  // New York City charges 8.875%. On a $1,000 chair that is $88.75 — and the
  // nearest whole basis point, 8.88%, would have charged $88.80. Five cents,
  // on every such order, is why rates are millionths.
  expect(taxOf(100_000, 88_750, false)).toBe(8875);
  expect(taxOf(100_000, 88_800, false)).toBe(8880);

  // Quebec's QST, 9.975%, the rate basis points cannot say at all: $199.99
  // owes 1994.90025 hundredths, which is $19.95 to the cent.
  expect(taxOf(19_999, 99_750, false)).toBe(1995);
});

test("a discount is spread in proportion, to the last penny", () => {
  // £10 off a £70 and a £30 line.
  expect(spread(1000, [7000, 3000])).toEqual([700, 300]);

  // Three equal lines and a sum that will not divide: the shares still add up
  // to exactly the discount, or the order is a penny out from itself.
  const shares = spread(1000, [1000, 1000, 1000]);
  expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
  expect(shares.sort()).toEqual([333, 333, 334]);

  // A discount bigger than the basket cannot hand money back.
  expect(spread(9999, [100, 100])).toEqual([100, 100]);
  expect(spread(500, [])).toEqual([]);
});

test("tax is charged on what was actually paid, not on the price before the code", () => {
  const totals = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 10_000, taxRatePpm: 200_000 }],
    pricesIncludeTax: false,
    discount: { kind: "percent", value: 1000 }, // 10% off
  });

  // £100 less 10% is £90; VAT at 20% on £90 is £18; the customer pays £108.
  expect(totals.discountCents).toBe(1000);
  expect(totals.taxCents).toBe(1800);
  expect(totals.totalCents).toBe(10_800);
});

test("two lines at different rates each keep their own", () => {
  // A book at 0% and a chair at 20%, with £10 off the basket. The discount has
  // to land proportionally or the tax comes out wrong, not merely uneven.
  const totals = orderTotals({
    lines: [
      { quantity: 1, unitPriceCents: 3000, taxRatePpm: 0 },
      { quantity: 1, unitPriceCents: 7000, taxRatePpm: 200_000 },
    ],
    pricesIncludeTax: false,
    discount: { kind: "fixed", value: 1000 },
  });

  expect(totals.lines.map((l) => l.discountCents)).toEqual([300, 700]);
  expect(totals.lines.map((l) => l.taxCents)).toEqual([0, 1260]);
  expect(totals.totalCents).toBe(2700 + 6300 + 1260);
});

test("prices that include tax do not have it added again", () => {
  const totals = orderTotals({
    lines: [{ quantity: 2, unitPriceCents: 1200, taxRatePpm: 200_000 }],
    pricesIncludeTax: true,
  });

  // Two at £12 is £24 on the shelf, and £24 is what is paid — of which £4 is
  // VAT. A shop that added 20% to a gross price would charge £28.80.
  expect(totals.totalCents).toBe(2400);
  expect(totals.taxCents).toBe(400);
  expect(totals.subtotalCents).toBe(2000);
});

test("shipping is taxed at its own rate, and a shipping code takes it off", () => {
  const withShipping = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 5000, taxRatePpm: 200_000 }],
    pricesIncludeTax: false,
    shipping: { priceCents: 500, taxRatePpm: 200_000 },
  });
  expect(withShipping.shippingCents).toBe(500);
  expect(withShipping.taxCents).toBe(1000 + 100);
  expect(withShipping.totalCents).toBe(5000 + 500 + 1100);

  const freeDelivery = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 5000, taxRatePpm: 200_000 }],
    pricesIncludeTax: false,
    shipping: { priceCents: 500, taxRatePpm: 200_000 },
    discount: { kind: "shipping", value: 0 },
  });
  // Free delivery is free, including the tax on the delivery.
  expect(freeDelivery.shippingCents).toBe(0);
  expect(freeDelivery.taxCents).toBe(1000);
  expect(freeDelivery.totalCents).toBe(6000);
});

test("a percentage cannot exceed the basket and a fixed amount cannot exceed it either", () => {
  expect(discountAmount({ kind: "percent", value: 50_000 }, 1000, 0)).toEqual({
    onItems: 1000,
    onShipping: 0,
  });
  expect(discountAmount({ kind: "fixed", value: 99_999 }, 1000, 0)).toEqual({
    onItems: 1000,
    onShipping: 0,
  });
});

test("an empty basket comes to nothing rather than throwing", () => {
  const totals = orderTotals({ lines: [], pricesIncludeTax: false });
  expect(totals.totalCents).toBe(0);
  expect(totals.lines).toEqual([]);
});

test("only the delivery options that actually apply are offered", () => {
  const rates = [
    {
      id: "letter",
      kind: "weight",
      priceCents: 395,
      minWeightGrams: 0,
      maxWeightGrams: 2000,
      minOrderCents: null,
      maxOrderCents: null,
      active: true,
    },
    {
      id: "parcel",
      kind: "weight",
      priceCents: 895,
      minWeightGrams: 2001,
      maxWeightGrams: 30_000,
      minOrderCents: null,
      maxOrderCents: null,
      active: true,
    },
    {
      id: "free-over-50",
      kind: "flat",
      priceCents: 0,
      minWeightGrams: null,
      maxWeightGrams: null,
      minOrderCents: 5000,
      maxOrderCents: null,
      active: true,
    },
    {
      id: "retired",
      kind: "flat",
      priceCents: 100,
      minWeightGrams: null,
      maxWeightGrams: null,
      minOrderCents: null,
      maxOrderCents: null,
      active: false,
    },
  ];

  const light = ratesFor(rates, { weightGrams: 500, subtotalCents: 2000 });
  expect(light.map((r) => r.id)).toEqual(["letter"]);

  const heavyAndDear = ratesFor(rates, {
    weightGrams: 5000,
    subtotalCents: 6000,
  });
  expect(heavyAndDear.map((r) => r.id)).toEqual(["parcel", "free-over-50"]);
});

test("a slug keeps its letters when the name has accents", async () => {
  const { slugify } = await import("./catalogue");
  // Not "cr-me-br-l-e": a French shop's URLs should not look like a mistake.
  expect(slugify("Crème brûlée")).toBe("creme-brulee");
  expect(slugify("   ")).toBe("item");
});

/**
 * A mandatory service charge, which is structurally shipping and behaves
 * differently in exactly three ways.
 *
 * It is a rate rather than an amount, because only this function knows what the
 * goods came to after a discount and that is what the charge is a percentage
 * of. A discount never touches it. And it is computed net even in a
 * tax-inclusive shop, because a percentage of a tax-inclusive total is a
 * service fee charged on somebody's sales tax.
 */
test("a service charge is a percentage of the goods, taxed on top", () => {
  const totals = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 10_000, taxRatePpm: 90_000 }],
    pricesIncludeTax: false,
    serviceCharge: { bp: 1800, taxRatePpm: 90_000 },
  });

  expect(totals.serviceChargeCents).toBe(1800);
  // 9% on the food and 9% on the charge, because the charge is revenue too.
  expect(totals.taxCents).toBe(900 + 162);
  expect(totals.totalCents).toBe(10_000 + 1800 + 900 + 162);
});

/**
 * On what they actually pay for their food, not the menu price of it.
 *
 * A table of eight given ten per cent off should be charged service on the
 * discounted amount. The other way round, a business could discount a bill and
 * still collect a gratuity on the part it gave away.
 */
test("a discount comes off before the charge is worked out", () => {
  const totals = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 10_000, taxRatePpm: 0 }],
    pricesIncludeTax: false,
    discount: { kind: "percent", value: 1000 },
    serviceCharge: { bp: 1800, taxRatePpm: 0 },
  });

  expect(totals.discountCents).toBe(1000);
  // 18% of 9,000, not of 10,000.
  expect(totals.serviceChargeCents).toBe(1620);
  expect(totals.totalCents).toBe(9000 + 1620);
});

/**
 * And a discount never comes off the charge itself.
 *
 * "Free delivery" is a thing somebody offers; "free service" is not. A coupon
 * that quietly ate an automatic gratuity would be taking money collected for
 * the staff.
 */
test("a free-delivery code does not touch the service charge", () => {
  const totals = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 5000, taxRatePpm: 0 }],
    pricesIncludeTax: false,
    shipping: { priceCents: 500, taxRatePpm: 0 },
    discount: { kind: "shipping", value: 0 },
    serviceCharge: { bp: 1000, taxRatePpm: 0 },
  });

  expect(totals.shippingCents).toBe(0);
  expect(totals.serviceChargeCents).toBe(500);
  expect(totals.totalCents).toBe(5000 + 500);
});

/**
 * Net in a tax-inclusive shop too, which is the case that could go quietly
 * wrong.
 *
 * £120 on a menu at 20% VAT is £100 of food and £20 of tax. A 10% charge is £10
 * — ten per cent of the food — and carries its own £2 of VAT. Ten per cent of
 * £120 would be £12, which is a service fee on the customer's VAT.
 */
test("a tax-inclusive shop charges service on the net, not the gross", () => {
  const totals = orderTotals({
    lines: [{ quantity: 1, unitPriceCents: 12_000, taxRatePpm: 200_000 }],
    pricesIncludeTax: true,
    serviceCharge: { bp: 1000, taxRatePpm: 200_000 },
  });

  expect(totals.subtotalCents).toBe(10_000);
  expect(totals.serviceChargeCents).toBe(1000);
  expect(totals.taxCents).toBe(2000 + 200);
  expect(totals.totalCents).toBe(10_000 + 1000 + 2200);
});

/** No charge is zero, and the total is what it always was. */
test("a bill with no service charge is unchanged", () => {
  const plain = orderTotals({
    lines: [{ quantity: 2, unitPriceCents: 750, taxRatePpm: 0 }],
    pricesIncludeTax: false,
  });
  expect(plain.serviceChargeCents).toBe(0);
  expect(plain.totalCents).toBe(1500);
});

/** The parts have to add up to the number somebody pays. */
test("the total is its parts, with a charge in them", () => {
  for (const bp of [500, 1250, 1800, 2000]) {
    for (const price of [199, 1050, 3333, 9999]) {
      const totals = orderTotals({
        lines: [{ quantity: 3, unitPriceCents: price, taxRatePpm: 75_000 }],
        pricesIncludeTax: false,
        shipping: { priceCents: 495, taxRatePpm: 75_000 },
        serviceCharge: { bp, taxRatePpm: 75_000 },
      });
      const net = totals.lines.reduce((sum, l) => sum + l.netCents, 0);
      expect(totals.totalCents).toBe(
        net +
          totals.shippingCents +
          totals.serviceChargeCents +
          totals.taxCents,
      );
    }
  }
});
