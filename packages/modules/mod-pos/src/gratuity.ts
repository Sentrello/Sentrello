/**
 * Tips and service charges, which are two different things.
 *
 * **A tip is voluntary and belongs to the staff.** The customer decides it, the
 * business holds it, and it posts to Tips Payable — a liability. It is not
 * income and never was.
 *
 * **A service charge is mandatory and belongs to the business.** It sets the
 * amount, it keeps it, it is revenue, and in most places it is taxable revenue.
 * In at least one of our markets it is lawful only once it has been clearly
 * disclosed in advance, which is why a business cannot switch one on here
 * without saying what its menu says about it.
 *
 * Confusing the two misstates what the business earned and what it owes its
 * people, in the same entry. Hence two functions, two accounts, and no shared
 * "gratuity" number anywhere.
 *
 * The arithmetic is here, with no database and no clock, because the parts that
 * go wrong are the base a percentage is taken on and the threshold a party has
 * to reach.
 */

/** What the owner has decided about asking for a tip. */
export interface TipPolicy {
  enabled: boolean;
  /** What a suggestion is a percentage of. */
  base: "subtotal" | "total";
  /** Basis points, in the order to show them. 1800 is 18%. */
  presetsBp: number[];
}

/** What the owner has decided about charging for service. */
export interface ServicePolicy {
  enabled: boolean;
  bp: number;
  /** Only parties this size or larger. Null is every bill. */
  minGuests: number | null;
  /** What the menu says. Without it the charge is not applied at all. */
  note: string | null;
  taxable: boolean;
}

/**
 * What to put on the screen when the till asks for a tip.
 *
 * Returns nothing at all when the owner has it switched off, which is the
 * default and is right for two of our four markets: a card machine asking a
 * British customer for a tip on a sandwich reads as the shop asking for money.
 *
 * **Each suggestion is rounded to the cent, from the base the owner chose.**
 * Not to a tidy amount — a till that offers "£4" when 18% is £3.87 has invented
 * a number the customer did not agree to, and the arithmetic on the receipt
 * would not add up for anybody who checked.
 */
export function tipSuggestions(
  policy: TipPolicy,
  bill: { subtotalCents: number; totalCents: number },
): { bp: number; cents: number }[] {
  if (!policy.enabled) return [];
  const base = policy.base === "total" ? bill.totalCents : bill.subtotalCents;
  // A negative or zero bill has nothing to tip on. A refund is not an occasion
  // for a suggestion.
  if (base <= 0) return [];
  return policy.presetsBp
    .filter((bp) => bp > 0)
    .map((bp) => ({ bp, cents: Math.round((base * bp) / 10_000) }));
}

/**
 * The mandatory charge on this bill, if there is one.
 *
 * `null` rather than zero when none applies, so a caller cannot accidentally
 * add a line that says "Service charge $0.00" — which reads to a customer as a
 * charge that was considered and to an auditor as a charge that was made.
 *
 * **Refused without a disclosure.** The note is what a menu says, and in
 * Colorado a required charge is lawful only if it was clearly disclosed in
 * advance. The product cannot check a menu, so it refuses to apply a charge the
 * business has not put into words — the one check it can actually make.
 *
 * **Always on the pre-tax subtotal**, and that is not an option. The charge is
 * part of what is being sold, so when it is taxable the tax is computed on the
 * subtotal *plus* the charge. Taking a percentage of a total that already
 * included tax would charge the customer a service fee on their sales tax.
 */
export function serviceCharge(
  policy: ServicePolicy,
  bill: { subtotalCents: number; guests: number | null },
): { cents: number; note: string; taxable: boolean } | null {
  if (!policy.enabled) return null;
  if (policy.bp <= 0) return null;
  const note = policy.note?.trim();
  if (!note) return null;
  if (bill.subtotalCents <= 0) return null;

  /*
   * A party nobody counted is not a large party.
   *
   * `guests` is null on a counter sale and on any bill where nobody entered a
   * number. Treating that as "big enough" would put an automatic gratuity on a
   * coffee, which is the case the disclosure was never written for.
   */
  if (policy.minGuests !== null) {
    if (bill.guests === null || bill.guests < policy.minGuests) return null;
  }

  return {
    cents: Math.round((bill.subtotalCents * policy.bp) / 10_000),
    note,
    taxable: policy.taxable,
  };
}

/** `1800` → `18%`, and `1850` → `18.5%`, for a screen or a receipt. */
export function asPercent(bp: number): string {
  const whole = bp / 100;
  return `${Number.isInteger(whole) ? whole : whole.toFixed(2).replace(/0$/, "")}%`;
}

/**
 * How a tip or a charge is shared out.
 *
 * A tip rarely belongs to one person. Most of it goes to whoever served the
 * table, some to the bar that made the drinks, sometimes to the kitchen, and a
 * service charge may be kept by the house — which is a different question from
 * a tip, because a service charge is the business's own revenue.
 *
 * Shares are basis points and they have to total exactly 10,000. Not "about":
 * a pool that sums to 9,999 loses a penny of somebody's evening on every bill,
 * and the one that sums to 10,001 pays out money the business never took.
 */
export interface Share {
  /** `server` is whoever served; the rest are pools the business keeps. */
  to: "server" | "bar" | "kitchen" | "house";
  bp: number;
}

/** Whether a set of shares can be used at all. */
export function sharesAddUp(shares: Share[]): boolean {
  if (shares.length === 0) return false;
  if (shares.some((s) => s.bp < 0)) return false;
  return shares.reduce((n, s) => n + s.bp, 0) === 10_000;
}

/**
 * Split an amount across the shares, to the cent, losing nothing.
 *
 * **Each share is the difference of two cumulative allocations**, never a
 * percentage of the amount rounded on its own. Three shares of a $10 tip at a
 * third each are 3.33, 3.33 and 3.34 this way, and 3.33 three times the obvious
 * way — which leaves a cent in the pool for ever and a payout that does not
 * match what was taken. This platform has the same rule for the drawer's cash
 * share, a refund's relief and a line's share of a discount, and it is written
 * down because it has been got wrong before.
 *
 * The remainder lands on the last share rather than the largest, because "the
 * last one carries the rounding" is a sentence somebody can check against the
 * numbers on a report.
 */
export function splitGratuity(
  totalCents: number,
  shares: Share[],
): { to: Share["to"]; cents: number }[] {
  if (!sharesAddUp(shares)) {
    throw new Error("shares must be positive and total 10,000 basis points");
  }
  const upTo = (bp: number) => Math.round((totalCents * bp) / 10_000);

  let runningBp = 0;
  let allocated = 0;
  const out: { to: Share["to"]; cents: number }[] = [];
  for (const [index, share] of shares.entries()) {
    runningBp += share.bp;
    const last = index === shares.length - 1;
    // The last share takes whatever is left, so the parts sum to the whole even
    // if a cumulative read were ever off by a cent.
    const cents = last ? totalCents - allocated : upTo(runningBp) - allocated;
    allocated += cents;
    out.push({ to: share.to, cents });
  }
  return out;
}
