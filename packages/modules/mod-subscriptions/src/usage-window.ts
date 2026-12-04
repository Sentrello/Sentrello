import { dayIn, dayOf } from "@sentrello/db/day";

/**
 * Which readings a usage charge covers.
 *
 * **Not calendar arithmetic, deliberately, and this is the one decision in
 * metered billing most likely to be "corrected" by somebody later.**
 *
 * The obvious shape is "step back one period from the run date". It is wrong,
 * for a reason that only shows up months in: a monthly schedule anchored on the
 * 31st clamps to the 28th in February and the anchor then stays there, so the
 * sequence of run dates is not reversible by stepping back. Invert it and the
 * window around that boundary either overlaps the one before — billing the same
 * gigabytes twice — or leaves a gap, which gives them away. Both are silent and
 * both reconcile.
 *
 * So the window is not derived, it is **remembered**: it starts where the last
 * one ended and runs up to the period boundary being billed. Nothing to invert,
 * no month arithmetic, and the question "has this been billed" is answered by
 * the row that says so rather than by agreeing with a calculation.
 *
 * It also makes two awkward cases fall out rather than need handling:
 *
 * - **A plan with no monthly fee.** Pay-for-what-you-use is a plan priced at
 *   nought with a meter on it. The recurring side of the run bills nothing and
 *   claims no period for it, so anything keyed on the recurring claim would
 *   never bill the usage at all.
 * - **A meter added to a plan that already has subscribers.** Readings recorded
 *   since they joined and never billed are billed on the next boundary rather
 *   than discarded. They were real and nobody has paid for them — and a business
 *   is not posting readings for a meter it has not set up.
 *
 * Both ends are days. A period boundary is a day, so the window runs from
 * midnight of its first day: a reading taken at nine in the morning of the day
 * a subscription started belongs to that subscription's first period.
 */

export interface UsageWindow {
  /** Inclusive. */
  from: Date;
  /** Exclusive — the boundary being billed. */
  to: Date;
  /** Nothing to bill: no time has passed, or all of it was free. */
  empty: boolean;
}

/**
 * The first day of the month a moment falls in, where the business is.
 *
 * `dayIn` gives the day; this takes its month. Both ends of a usage window are
 * days, and a monthly settlement's ends are the first of a month — so an
 * instance in Denver settles on the 1st in Denver rather than at seven in the
 * evening on the 31st, which is when midnight UTC arrives there.
 */
export function monthStartIn(when: Date, zone: string | null): Date {
  const day = dayIn(when, zone);
  return new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1, 0, 0, 0, 0),
  );
}

/**
 * The last boundary of a charge's own period that has passed where the
 * business is, stepping from the day the subscription began.
 *
 * A quarterly charge on a yearly subscription settles each quarter after it
 * closes. Measured against the renewal instead, the first night with a reading
 * on it billed everything so far and claimed the window up to a renewal months
 * away, so whatever was read after that night was never billed.
 */
export function lastBoundaryIn(
  anchor: Date,
  step: (at: Date) => Date,
  when: Date,
  zone: string | null,
): Date {
  const today = dayIn(when, zone).getTime();
  let at = dayOf(anchor);
  // A ceiling, not a rule, for the same reason as `carriedPeriods` below.
  for (let i = 0; i < 1000; i += 1) {
    const next = step(at);
    if (next.getTime() > today) break;
    at = next;
  }
  return at;
}

/**
 * How long an amount has been carried, in whole periods.
 *
 * Counted forward from where the window starts, never backwards: stepping
 * forward is what the schedule itself does, so the count agrees with the dates
 * the subscription actually billed on. The answer is "how many boundaries have
 * passed without settling", and the plan's `carryPeriods` is what it is
 * compared against.
 */
export function carriedPeriods(
  from: Date,
  to: Date,
  step: (at: Date) => Date,
): number {
  let at = step(from);
  let periods = 0;
  // A thousand is a ceiling, not a rule: a window a thousand periods wide is a
  // profile somebody has edited by hand, and a loop that cannot end is worse
  // than a number that is too big.
  while (at.getTime() <= to.getTime() && periods < 1_000) {
    periods += 1;
    at = step(at);
  }
  return Math.max(0, periods - 1);
}

export function usageWindow(input: {
  /** The boundary being billed — the subscription's `nextRunAt`. */
  periodStart: Date;
  /**
   * Where the last usage charge for this meter ended. Null the first time.
   */
  lastBilledTo: Date | null;
  /**
   * When billing began for this subscription: `startedAt`, or the first run
   * where it has not billed yet. Read as the whole day it fell on.
   */
  startedAt: Date | null;
  /** Free until this day, so usage up to it is free too. */
  trialEndsAt: Date | null;
}): UsageWindow {
  const to = input.periodStart;

  /*
   * The latest of the three floors, because each one is a reason not to look
   * further back: already billed, not yet a customer, not yet paying.
   *
   * A trial's usage is free. "Free for 30 days" that arrives with a bill for
   * the gigabytes used in those 30 days is a complaint, correctly made — and
   * the first invoice is raised the day the trial ends, so without this clamp
   * it would carry exactly that.
   */
  const floors = [
    input.lastBilledTo,
    input.startedAt ? dayOf(input.startedAt) : null,
    input.trialEndsAt ? dayOf(input.trialEndsAt) : null,
  ].filter((date): date is Date => date !== null);

  const from =
    floors.length === 0
      ? to
      : new Date(Math.max(...floors.map((date) => date.getTime())));

  return { from, to, empty: from.getTime() >= to.getTime() };
}
