/**
 * How close a piece of paperwork is to being useless.
 *
 * Pure so it can be tested against awkward dates without a database — and the
 * dates are the whole difficulty. "Expires on the 1st" means it is valid on
 * the 1st and not on the 2nd, and a certificate that lapses at the wrong hour
 * because of a timezone is exactly the kind of wrong nobody notices until a
 * site turns them away.
 */

export type ExpiryState = "expired" | "expiring" | "valid" | "none";

export interface Expiry {
  state: ExpiryState;
  /** Whole days until it lapses. Negative once it has. Null with no expiry. */
  daysRemaining: number | null;
}

const DAY = 86_400_000;

/** Midnight UTC on the day a date falls, so comparisons are day-to-day. */
function startOfDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function expiryOf(
  expiresOn: Date | string | null | undefined,
  options: { now?: Date; warnWithinDays?: number } = {},
): Expiry {
  if (!expiresOn) return { state: "none", daysRemaining: null };

  const due = expiresOn instanceof Date ? expiresOn : new Date(expiresOn);
  if (Number.isNaN(due.getTime()))
    return { state: "none", daysRemaining: null };

  const now = options.now ?? new Date();
  const warnWithin = options.warnWithinDays ?? 30;

  // Compared as whole days, not instants: a certificate valid "until the 1st"
  // is valid all day on the 1st, whatever time it is when someone looks.
  const daysRemaining = Math.round((startOfDay(due) - startOfDay(now)) / DAY);

  if (daysRemaining < 0) return { state: "expired", daysRemaining };
  if (daysRemaining <= warnWithin) return { state: "expiring", daysRemaining };
  return { state: "valid", daysRemaining };
}

/** Worst first: what has lapsed, then what is closest to lapsing. */
export function byUrgency<T extends { expiresOn: Date | string | null }>(
  documents: T[],
  options: { now?: Date; warnWithinDays?: number } = {},
): (T & { expiry: Expiry })[] {
  return documents
    .map((d) => ({ ...d, expiry: expiryOf(d.expiresOn, options) }))
    .sort((a, b) => {
      // Anything without an expiry sinks: it can never become urgent.
      if (a.expiry.daysRemaining === null) return 1;
      if (b.expiry.daysRemaining === null) return -1;
      return a.expiry.daysRemaining - b.expiry.daysRemaining;
    });
}
