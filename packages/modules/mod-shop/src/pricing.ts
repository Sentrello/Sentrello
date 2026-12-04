/**
 * What an order comes to.
 *
 * Pure arithmetic, no database: this is the part that is wrong in a way nobody
 * notices for six months, so it is written where it can be checked on its own.
 *
 * Integer cents throughout, millionths for rates (99,750 is Quebec's 9.975%,
 * which basis points cannot say), and rounding done once per line rather than
 * once at the end. Rounding at the end makes a two-line order
 * disagree with the sum of its own lines by a penny, and the person it argues
 * with is a customer holding a receipt.
 */

import { taxOf } from "@sentrello/db/money";

export interface PricedLine {
  quantity: number;
  unitPriceCents: number;
  /** Millionths: 88,750 is 8.875%. */
  taxRatePpm: number;
}

export interface LineTotals {
  /** Before tax, after this line's share of any discount. */
  netCents: number;
  taxCents: number;
  grossCents: number;
  /** This line's share of the order's discount, in cents. */
  discountCents: number;
}

export interface OrderTotals {
  lines: LineTotals[];
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  /** A mandatory service charge, net of its own tax. Zero when none applies. */
  serviceChargeCents: number;
  taxCents: number;
  totalCents: number;
}

/**
 * The tax inside a gross amount, or on top of a net one.
 *
 * Two formulas, and using the wrong one is not a rounding error — it is the
 * tax rate. The UK and the EU quote gross to consumers; the US quotes net and
 * adds tax at the till, which is why the shop has a setting for it.
 *
 * The shop wrote this out and so did the invoicing side, which is two
 * implementations of one sum and a rounding complaint waiting to be filed
 * against whichever of them was asked. It lives in `@sentrello/db/money` now
 * and is re-exported here so the shop's own callers keep reading as they did.
 */
export { taxOf };

export interface DiscountLike {
  /** percent | fixed | shipping */
  kind: string;
  /** Basis points for a percentage, cents for a fixed amount. */
  value: number;
}

/**
 * Spreads a discount across lines in proportion to what each is worth.
 *
 * A £10 code on a basket of a £70 chair and a £30 lamp takes £7 off one and £3
 * off the other, so each line's tax is charged on what was actually paid for
 * it. Taking it all off the first line would tax the second on money nobody
 * handed over — and if the two lines sit at different tax rates, the total
 * itself comes out wrong.
 *
 * The remainder from rounding goes to the largest line, so the shares add up
 * to exactly the discount rather than to a penny less.
 */
export function spread(amountCents: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (amountCents <= 0 || total <= 0) return weights.map(() => 0);

  const capped = Math.min(amountCents, total);
  const shares = weights.map((w) => Math.floor((capped * w) / total));
  let remainder = capped - shares.reduce((sum, s) => sum + s, 0);

  // Largest first, so the extra pennies land where they are least visible.
  const order = weights
    .map((w, i) => [w, i] as const)
    .sort((a, b) => b[0] - a[0]);
  for (const [, index] of order) {
    if (remainder <= 0) break;
    shares[index] = (shares[index] ?? 0) + 1;
    remainder -= 1;
  }
  return shares;
}

/**
 * Divide an amount by ratios, cent-exact, with nothing lost or invented.
 *
 * **Not `spread`, and the difference matters.** `spread` caps at the sum of
 * its weights, because what it apportions is a discount and a discount cannot
 * exceed the lines it comes off. Hand it a bill of 1273 and three equal
 * weights and it returns one penny each, which is right for its own job and
 * catastrophic for this one.
 *
 * This one treats the weights as ratios and hands out the whole amount. Ten
 * ways on 12730 is 1273 each; three ways is 425, 424, 424 — floored, with the
 * leftover pennies going to the largest weights first, and the shares summing
 * back to the amount by construction rather than by hope.
 *
 * Deterministic, because a bill split today has to reprint the same way in a
 * year. Equal weights keep their original order, so share one is the one that
 * carries the extra penny every time.
 */
export function apportion(amountCents: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (weights.length === 0) return [];
  if (total <= 0) return weights.map(() => 0);
  if (amountCents <= 0) return weights.map(() => 0);

  const shares = weights.map((w) => Math.floor((amountCents * w) / total));
  let remainder = amountCents - shares.reduce((sum, s) => sum + s, 0);

  // Largest weight first, and a stable order among equals, so the same split
  // falls the same way every time it is worked out.
  const order = weights
    .map((w, i) => [w, i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, index] of order) {
    if (remainder <= 0) break;
    shares[index] = (shares[index] ?? 0) + 1;
    remainder -= 1;
  }
  return shares;
}

/** What a code is worth against a subtotal, in cents. */
export function discountAmount(
  discount: DiscountLike,
  subtotalCents: number,
  shippingCents: number,
): { onItems: number; onShipping: number } {
  if (discount.kind === "shipping") {
    return { onItems: 0, onShipping: shippingCents };
  }
  if (discount.kind === "fixed") {
    return { onItems: Math.min(discount.value, subtotalCents), onShipping: 0 };
  }
  // Percent, in basis points, and never more than the basket is worth.
  const percent = Math.min(discount.value, 10_000);
  return {
    onItems: Math.round((subtotalCents * percent) / 10_000),
    onShipping: 0,
  };
}

export interface TotalsInput {
  lines: PricedLine[];
  /** Whether the unit prices already include tax. */
  pricesIncludeTax: boolean;
  shipping?: { priceCents: number; taxRatePpm: number };
  /**
   * A mandatory service charge, as a rate rather than an amount.
   *
   * A rate, because only this function knows what the goods came to after a
   * discount — and that is what the charge is a percentage of. A table of eight
   * given ten per cent off should be charged service on what they actually pay
   * for their food, not on the menu price of it.
   *
   * Basis points, like every other percentage here. Structurally this is
   * shipping: an amount added to the bill and taxed at its own rate. The
   * difference is that a discount never touches it — "free delivery" is a thing
   * somebody offers and "free service" is not, and a coupon that quietly ate an
   * automatic gratuity would be taking money from the staff it was collected
   * for.
   */
  serviceCharge?: { bp: number; taxRatePpm: number };
  /** One discount, for the callers that only ever have one. */
  discount?: DiscountLike;
  /**
   * Several, applied in order.
   *
   * A shop can have a sale running *and* take a code, and a shopper expects
   * the code to come off the sale price rather than the original. So each is
   * worked out against what is left after the one before it — which also means
   * two 50% discounts take three quarters off, not everything.
   */
  discounts?: DiscountLike[];
}

/**
 * The whole order, from lines to a number somebody pays.
 *
 * Order of operations, which is the part that matters: line amounts, then the
 * discount spread across them, then tax on what is left, then shipping and its
 * own tax. Tax is charged on what is actually paid — a buyer taxed on money
 * they did not hand over has a complaint that is also correct.
 */
export function orderTotals(input: TotalsInput): OrderTotals {
  const gross = input.lines.map((l) => l.quantity * l.unitPriceCents);
  const subtotalRaw = gross.reduce((sum, amount) => sum + amount, 0);

  const shippingPrice = input.shipping?.priceCents ?? 0;
  const chain = input.discounts ?? (input.discount ? [input.discount] : []);
  const discount = chain.reduce(
    (sofar, one) => {
      const step = discountAmount(
        one,
        subtotalRaw - sofar.onItems,
        shippingPrice - sofar.onShipping,
      );
      return {
        onItems: sofar.onItems + step.onItems,
        onShipping: sofar.onShipping + step.onShipping,
      };
    },
    { onItems: 0, onShipping: 0 },
  );

  const shares = spread(discount.onItems, gross);

  const lines: LineTotals[] = input.lines.map((line, i) => {
    const amount = (gross[i] ?? 0) - (shares[i] ?? 0);
    const tax = taxOf(amount, line.taxRatePpm, input.pricesIncludeTax);
    return {
      // With tax-inclusive pricing the amount already contains the tax, so the
      // net is what is left after taking it out.
      netCents: input.pricesIncludeTax ? amount - tax : amount,
      taxCents: tax,
      grossCents: input.pricesIncludeTax ? amount : amount + tax,
      discountCents: shares[i] ?? 0,
    };
  });

  /*
   * The charge, on the goods after any discount and before any tax.
   *
   * Net rather than gross even in a tax-inclusive shop, because a percentage of
   * a tax-inclusive total is a service fee charged on somebody's sales tax.
   * The charge is defined net and its own tax goes on top, which is the same
   * arithmetic in both pricing conventions and the only one that is defensible
   * line by line on a receipt.
   */
  const netItemsBeforeCharge = lines.reduce((sum, l) => sum + l.netCents, 0);
  const serviceChargeCents = input.serviceCharge
    ? Math.round((netItemsBeforeCharge * input.serviceCharge.bp) / 10_000)
    : 0;
  const serviceChargeTax = input.serviceCharge
    ? taxOf(serviceChargeCents, input.serviceCharge.taxRatePpm, false)
    : 0;

  const shippingCents = shippingPrice - discount.onShipping;
  const shippingTax = input.shipping
    ? taxOf(shippingCents, input.shipping.taxRatePpm, input.pricesIncludeTax)
    : 0;

  const netItems = netItemsBeforeCharge;
  const taxCents =
    lines.reduce((sum, l) => sum + l.taxCents, 0) +
    shippingTax +
    serviceChargeTax;
  const netShipping = input.pricesIncludeTax
    ? shippingCents - shippingTax
    : shippingCents;

  return {
    lines,
    // The subtotal is what the goods came to before any discount, because that
    // is what a customer expects to see above the line that takes it off.
    subtotalCents: input.pricesIncludeTax
      ? subtotalRaw -
        input.lines.reduce(
          (sum, l, i) => sum + taxOf(gross[i] ?? 0, l.taxRatePpm, true),
          0,
        )
      : subtotalRaw,
    discountCents: discount.onItems + discount.onShipping,
    shippingCents: netShipping,
    serviceChargeCents,
    taxCents,
    totalCents: netItems + netShipping + serviceChargeCents + taxCents,
  };
}

export interface RateLike {
  id: string;
  kind: string;
  priceCents: number;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  minOrderCents: number | null;
  maxOrderCents: number | null;
  active: boolean;
}

/**
 * Which delivery options apply to this basket.
 *
 * A rate whose bounds exclude the order is not offered at all, rather than
 * offered and refused at the end: a customer who picks "Royal Mail, £3.95" and
 * is told at payment that their order is too heavy has been quoted a price
 * that was never available.
 */
export function ratesFor(
  rates: RateLike[],
  basket: { weightGrams: number; subtotalCents: number },
): RateLike[] {
  return rates.filter((rate) => {
    if (!rate.active) return false;
    if (rate.kind === "weight") {
      if (
        rate.minWeightGrams !== null &&
        basket.weightGrams < rate.minWeightGrams
      ) {
        return false;
      }
      if (
        rate.maxWeightGrams !== null &&
        basket.weightGrams > rate.maxWeightGrams
      ) {
        return false;
      }
    }
    // Value bounds apply to any kind, because "free over £50" is a flat rate
    // of nothing with a floor under it rather than a kind of its own.
    if (
      rate.minOrderCents !== null &&
      basket.subtotalCents < rate.minOrderCents
    ) {
      return false;
    }
    if (
      rate.maxOrderCents !== null &&
      basket.subtotalCents > rate.maxOrderCents
    ) {
      return false;
    }
    return true;
  });
}
