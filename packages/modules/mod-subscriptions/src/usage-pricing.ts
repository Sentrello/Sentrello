import { MoneyError } from "@sentrello/db/money";

/**
 * What a period of usage comes to once the plan's own terms are applied: the
 * allowance, the cent, and the floor.
 *
 * The tiers themselves are in `usage-tiers`, which is where a counted or a peak
 * charge is priced. This file is the part that runs afterwards and is the same
 * whichever measure produced the amount — and the part a resold service needs on
 * its own, because its price arrives with the reading and never meets a tier.
 *
 * Pure, integer arithmetic, no floats, in a module where a rounding choice is
 * somebody's bill.
 */

// ---------------------------------------------------------------------------
// Settling a period: the allowance, the floor, and what is carried
// ---------------------------------------------------------------------------

/** A cent is ten thousand millionths. */
export const MICROS_PER_CENT = 10_000;

/** What a reading of a `cost` meter carries: a count, and what it cost. */
export interface CostReading {
  quantity: number;
  amountMicros: number;
}

/**
 * What a period of a `cost` meter comes to, in millionths.
 *
 * No tiers: each reading arrived knowing its own price, because the price was
 * not ours to work out — a provider's charge with our markup already on it, a
 * rate that varies by which call it was. Adding them up is the whole of it, and
 * the reason this is a measure of its own rather than a tier table with forty
 * rungs is that a price list is not a tier table and never becomes one.
 */
export function priceCost(readings: CostReading[]): {
  quantity: number;
  amountMicros: number;
} {
  let quantity = 0;
  let amountMicros = 0;
  for (const [i, reading] of readings.entries()) {
    if (!Number.isInteger(reading.amountMicros) || reading.amountMicros < 0) {
      throw new MoneyError(
        `reading ${i + 1}: an amount must be a whole number of millionths, and not negative`,
      );
    }
    if (!Number.isInteger(reading.quantity) || reading.quantity < 0) {
      throw new MoneyError(
        `reading ${i + 1}: a quantity must be a whole number of units, and not negative`,
      );
    }
    quantity += reading.quantity;
    amountMicros += reading.amountMicros;
  }
  return { quantity, amountMicros };
}

/** What a settled period does: bill this much, or carry it and bill nothing. */
export interface Settlement {
  /** Raise a line for this, and claim the window. False carries it instead. */
  bill: boolean;
  amountCents: number;
  /** The sub-cent part, to be added into the next charge for this meter. */
  remainderMicros: number;
  /** Why, in a sentence a customer could read. */
  says: string;
}

/**
 * The three things that stand between a period's usage and an invoice line.
 *
 * In this order, and the order matters:
 *
 * 1. **The allowance** comes off first, and does not roll over. Taking it off
 *    after the floor would make a business that used nothing past its allowance
 *    look like one with a tiny balance to carry.
 * 2. **The cent** is taken next: millionths floor to whole cents in the
 *    customer's favour, and the fraction left over is carried rather than
 *    dropped. Dropping it loses part of every period's charge, always in the
 *    same direction, on exactly the meters that record millions of small
 *    amounts.
 * 3. **The floor** decides whether what is left is worth invoicing. Below it,
 *    nothing is billed and nothing is claimed — so the window does not move and
 *    the next period covers both, which is carry-forward with no bookkeeping of
 *    its own. `carryExhausted` is the other half: carried long enough, it bills
 *    whatever it amounts to, because carrying indefinitely is how a small
 *    kindness becomes an audit finding.
 *
 * Pure, and the only place these three interact. Each of them alone is simple
 * and all three together are where a usage bill goes quietly wrong.
 */
export function settleUsage(input: {
  /** The period's total before anything is taken off, in millionths. */
  amountMicros: number;
  /** What the last settled period could not express in whole cents. */
  carriedMicros: number;
  includedMicros: number;
  minimumCents: number;
  /** Carried as long as the plan allows: bill it whatever it comes to. */
  carryExhausted: boolean;
}): Settlement {
  const gross = input.amountMicros + input.carriedMicros;
  const chargeable = Math.max(0, gross - input.includedMicros);
  const cents = Math.floor(chargeable / MICROS_PER_CENT);
  const fraction = chargeable - cents * MICROS_PER_CENT;

  if (chargeable === 0) {
    return {
      bill: false,
      amountCents: 0,
      remainderMicros: 0,
      says:
        input.includedMicros > 0 && gross > 0
          ? "Inside what the plan includes, so there is nothing to pay."
          : "Nothing used, so there is nothing to pay.",
    };
  }

  if (cents < input.minimumCents && !input.carryExhausted) {
    /*
     * Carried whole, fraction and all: nothing is claimed, so the readings are
     * still inside the next window and will be counted again. Reporting a
     * remainder here as well would count the same millionths twice.
     */
    return {
      bill: false,
      amountCents: 0,
      remainderMicros: 0,
      says: `Under the ${input.minimumCents} cent minimum, so it carries to the next bill rather than being invoiced on its own.`,
    };
  }

  return {
    bill: true,
    amountCents: cents,
    remainderMicros: fraction,
    says:
      input.carryExhausted && cents < input.minimumCents
        ? "Carried as long as the plan allows, so it is billed now whatever it comes to."
        : "Billed for this period.",
  };
}
