import { dayOf } from "@sentrello/db/day";
import type { shopVariants } from "./schema";

/**
 * Selling something before it exists.
 *
 * The reference calls it a preorder; a business calls it a presale, and it is the
 * thing a maker asks for first: take the orders now, make them in March. The
 * first pass of this module dropped it, which meant a business with a run of
 * three hundred prints had to either lie about stock or turn the money away.
 *
 * It is deliberately not "backorder with nicer words". A backorder is stock
 * that ran out and will be replaced; a presale is a promise with a date on it,
 * a number the business can actually make, and a line on the product page
 * saying so. Three things follow, and they are what this file is:
 *
 *  - **A presale ends.** After `preorderEndsAt` the variant is an ordinary
 *    line again, on ordinary stock, and nobody has to remember to edit it on
 *    the day.
 *  - **A promise is counted.** `preorderSold` is what has been promised, and
 *    `preorderLimit` is what the business can make. It stops there.
 *  - **The buyer is told.** `preorderNote` reaches the basket and the order,
 *    because "ships from 14 March" is the difference between a presale and a
 *    complaint.
 */

type Variant = typeof shopVariants.$inferSelect;

/**
 * Whether a variant is on presale today.
 *
 * "Today" rather than "at this moment", because `preorderEndsAt` is a day. The
 * screen slices the stored value to ten characters for a date input and sends it
 * back through `new Date(...).toISOString()`, so what arrives is the chosen day at
 * midnight UTC wearing a timestamp's clothes. Compared with the clock — which is
 * what this did — a presale ending on the 15th closed at the first second of the
 * 15th, so the last day of every presale never happened.
 *
 * `today` is the business's day, `dayIn(now, zone)`, and every caller in the
 * shop passes it, read once per page or per basket. The default of `dayOf(now)`
 * is UTC's day, which closed a New York presale at eight on the evening of its
 * last day; it is left for a caller with no organization to ask about.
 */
export function onPreorder(
  variant: Variant,
  now = new Date(),
  today = dayOf(now),
): boolean {
  if (!variant.preorder) return false;
  // A window that has closed is not a presale, whatever the flag says.
  if (!variant.preorderEndsAt) return true;
  return dayOf(variant.preorderEndsAt).getTime() >= today.getTime();
}

/** How many more may be promised. Null is "as many as are asked for". */
export function preorderRemaining(
  variant: Variant,
  now = new Date(),
  today = dayOf(now),
): number | null {
  if (!onPreorder(variant, now, today)) return 0;
  if (variant.preorderLimit === null) return null;
  return Math.max(0, variant.preorderLimit - (variant.preorderSold ?? 0));
}

/**
 * Whether this many can be bought, and why not.
 *
 * The single place the question is answered, because it is asked three times —
 * adding to a basket, reading a basket back, and placing the order — and three
 * answers is how something oversells between the second and the third.
 */
export function canBuy(
  variant: Variant,
  quantity: number,
  /**
   * How many are free to sell across the places that sell, or null when the
   * variant is not tracked at all.
   *
   * Passed in rather than read here, because stock now lives in rows per
   * location and this function is deliberately pure — it is the one place the
   * question is answered and it must give the same answer to all three callers
   * without any of them waiting on a query it made itself.
   */
  available: number | null,
  now = new Date(),
  /** The business's day; see `onPreorder`. */
  today = dayOf(now),
): { ok: true } | { ok: false; reason: string; available?: number } {
  if (onPreorder(variant, now, today)) {
    const left = preorderRemaining(variant, now, today);
    if (left === null || left >= quantity) return { ok: true };
    /*
     * The same rule the stock branch below follows, and this branch did not.
     *
     * It put the figure in the refusal — "only 2 left in the presale" — which
     * reaches the public basket route verbatim and tells a competitor how big
     * the run is. The brochure page promises the opposite in those words: the
     * buyer is told a date, never a count. So the number travels beside the
     * refusal instead, where a caller whose reader is staff picks it up; the
     * till already turns it into "only 2 free to sell".
     *
     * "Fully committed" stays as it is. That is a state rather than a figure,
     * and a shopper who cannot buy needs to know which.
     */
    return {
      ok: false,
      reason:
        left === 0
          ? "the presale is fully committed"
          : "there is not that much left in the presale",
      available: left,
    };
  }

  if (!variant.trackStock || available === null) return { ok: true };
  if (variant.allowBackorder) return { ok: true };
  if (available >= quantity) return { ok: true };
  /*
   * The count is returned beside the refusal, and the refusal itself stays
   * vague on purpose.
   *
   * "There are not enough left" is what a shopper is told: a number on a public
   * page tells a competitor what the business turns over. Somebody standing at
   * the till is staff, and "only two free to sell" is the difference between
   * checking the stock room and apologising to a queue. Callers decide which of
   * the two their reader is.
   */
  return { ok: false, reason: "there are not enough left", available };
}

/**
 * What the storefront says about it.
 *
 * Never a count. A number in stock on a public page tells a competitor what
 * the business turns over; "on presale, ships from 14 March" tells a customer
 * what they need to know.
 */
export function availability(
  variant: Variant,
  available: number | null,
  now = new Date(),
  /** The business's day; see `onPreorder`. */
  today = dayOf(now),
): {
  available: boolean;
  preorder: boolean;
  note: string | null;
  endsAt: string | null;
} {
  const preorder = onPreorder(variant, now, today);
  return {
    available: canBuy(variant, 1, available, now, today).ok,
    preorder,
    note: preorder ? variant.preorderNote : null,
    endsAt:
      preorder && variant.preorderEndsAt
        ? variant.preorderEndsAt.toISOString()
        : null,
  };
}
