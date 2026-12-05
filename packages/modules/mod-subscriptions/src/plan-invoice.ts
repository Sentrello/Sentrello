import { dayOf } from "@sentrello/db/day";
import { bpToPpm, documentTotals } from "@sentrello/db/money";
import {
  anchorFrom,
  type Interval,
  inTrial,
  nextRun,
} from "@sentrello/db/subscriptions";
import { calendarDay } from "@sentrello/module-sdk";
import { periodNote } from "./billing";

/**
 * What tonight's run will do to one subscription, worked out without doing it.
 *
 * The decision used to live inside the loop that acts on it: twenty lines of
 * `continue` and `await stop()` interleaved with the writes. Which meant the
 * only way to find out what a customer would be charged was to charge them —
 * and the two questions people actually ask, "what is my next invoice" and
 * "what is the run going to do tonight", had no answer in the product at all.
 *
 * So the deciding is a function and the acting is the caller. Pure: a profile
 * row, the plan's name, the business's timezone, a clock. No database, no
 * writes, nothing to mock. The run calls it and does as it says; the portal
 * calls it and shows what it said; a test calls it and asserts on a value.
 *
 * It returns an **action**, not a reason, because the reasons are not
 * interchangeable — a trial waits, a cancellation stops, a free plan moves its
 * schedule on and bills nothing, and an unpriced subscription has to be left
 * exactly where it is until somebody fixes it. A function that returned
 * "skipped" for all four would have to be read alongside the caller to mean
 * anything, which is the arrangement this replaces.
 *
 * Every `says` is written for a customer to read, because one of the two
 * callers shows it to one.
 */

/** What a planned invoice comes to. The same arithmetic the real one uses. */
export interface PlannedMoney {
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

/**
 * What it will come to, through the arithmetic the invoice itself will use.
 *
 * `documentTotals` and not a multiplication, because the difference between the
 * two is the tax — and whether the price already contains it is the business's
 * answer, which is the whole of the bug this function was written beside. A
 * preview that multiplied price by quantity would show a UK subscriber a figure
 * £20 under what arrives.
 */
export function plannedTotals(
  planned: PlannedInvoice,
  options: { pricesIncludeTax: boolean },
): PlannedMoney | null {
  if (planned.action !== "bill") return null;
  const totals = documentTotals(
    planned.lines.map((line) => ({
      quantity: line.quantity,
      unitPrice: line.unitPriceCents,
      taxRatePpm: line.taxRatePpm,
      taxDefinitionId: line.taxDefinitionId,
      taxes: line.taxes,
    })),
    null,
    options,
  );
  return {
    subtotalCents: totals.subtotal,
    taxCents: totals.tax,
    totalCents: totals.total,
  };
}

/** One line of what will be billed. The shape `raiseInvoice` takes. */
export interface PlannedLine {
  description: string;
  quantity: number;
  unitPriceCents: number;
  taxRatePpm: number;
  taxDefinitionId: string | null;
  /** Every named tax, when the line carries more than one. */
  taxes?: { taxDefinitionId: string; ratePpm: number }[];
  unit: string;
}

/** What the schedule becomes once the caller has acted. */
export interface PlannedSchedule {
  nextRunAt: Date;
  billedThroughAt: Date;
  active: boolean;
}

export type PlannedInvoice =
  | {
      action: "bill";
      periodStart: Date;
      periodEnd: Date;
      currency: string;
      note: string;
      lines: PlannedLine[];
      schedule: PlannedSchedule;
      says: string;
    }
  /** The agreement is over: stop the profile, with this status if given. */
  | { action: "stop"; status?: string; says: string }
  /** Nothing today, and the schedule does not move. Paused, or in a trial. */
  | { action: "wait"; says: string }
  /** Nothing to bill, but the period has passed: move the schedule on. */
  | { action: "advance"; schedule: PlannedSchedule; says: string }
  /** Something is wrong with the data and only a person can fix it. */
  | { action: "refuse"; reason: string; says: string };

export interface PlanContext {
  /** When the run is happening, or when somebody asked for the preview. */
  now: Date;
  /** The business's timezone, for deciding whether a trial has ended. */
  timezone: string | null;
  /**
   * The plan as it stands, read for its name and nothing else — price, tax and
   * quantity are on the subscription, so a plan renamed or repriced today
   * still bills yesterday's agreement.
   *
   * `null` where the profile names a plan: it has been deleted, which is the
   * one thing here that needs a person.
   */
  plan: { name: string } | null;
  /**
   * What they used, already priced, for the period that has just closed.
   *
   * Handed in rather than worked out here, because readings are rows and this
   * function must stay a function — the arithmetic that produced them is in
   * `usage-pricing`, which is pure for the same reason.
   *
   * **In arrear, and that is not a setting.** You cannot bill for usage that has
   * not happened, so an invoice carries the recurring charge for the period
   * starting and the usage for the period that ended. A subscription's first
   * invoice has no usage line: no period has closed yet.
   */
  usage?: PlannedLine[];
}

/** The profile fields this reads. A subset, so a caller may pass the row. */
export interface PlannableProfile {
  name: string | null;
  interval: string;
  intervalCount: number | null;
  nextRunAt: Date;
  endsOn: Date | null;
  planItemId: string | null;
  quantity: number | null;
  unitPriceCents: number | null;
  taxRateBp: number | null;
  taxRatePpm: number | null;
  taxDefinitionId: string | null;
  /** Several named taxes, resolved for the subscriber; see `tax.ts`. */
  taxes?: { taxDefinitionId: string; ratePpm: number }[];
  currency: string;
  status: string;
  trialEndsAt: Date | null;
  cancelAt: Date | null;
  /**
   * The day of the month it falls on, so a month that clamped the 31st to
   * the 28th does not keep it there. Null steps from the next run itself.
   */
  anchorDay?: number | null;
}

export function planInvoice(
  profile: PlannableProfile,
  context: PlanContext,
): PlannedInvoice {
  const periodStart = profile.nextRunAt;
  const periodEnd = nextRun(
    periodStart,
    profile.interval as Interval,
    profile.intervalCount ?? 1,
    anchorFrom(profile.anchorDay),
  );
  const day = (date: Date) => calendarDay(dayOf(date));
  const schedule: PlannedSchedule = {
    nextRunAt: periodEnd,
    billedThroughAt: periodEnd,
    active: profile.endsOn ? periodEnd <= profile.endsOn : true,
  };

  /*
   * A schedule that has run out stops before it bills again — compared against
   * this period's own start rather than the next one, so a subscription ending
   * on the 30th raises the invoice due on the 30th and then stops, rather than
   * stopping a period early.
   */
  if (profile.endsOn && periodStart > profile.endsOn) {
    return {
      action: "stop",
      says: `This subscription ran until ${day(profile.endsOn)} and has finished. Nothing further will be billed.`,
    };
  }

  if (profile.status === "paused") {
    return {
      action: "wait",
      says: "This subscription is paused, so nothing is being billed. The schedule stands still rather than running up invoices nobody agreed to, and picks up where it left off.",
    };
  }

  if (profile.status === "cancelled") {
    return {
      action: "stop",
      says: "This subscription has been cancelled. Nothing further will be billed.",
    };
  }

  if (inTrial(profile.trialEndsAt, context.now, context.timezone)) {
    return {
      action: "wait",
      says: `Free until ${day(profile.trialEndsAt as Date)}. The first invoice is raised the day the trial ends, not before.`,
    };
  }

  /*
   * A cancellation takes effect at the end of the period already paid for,
   * which is this comparison: the next period starts on or after the leaving
   * date, so there is no next period.
   */
  if (profile.cancelAt && periodStart >= profile.cancelAt) {
    return {
      action: "stop",
      status: "cancelled",
      says: `This subscription was set to end on ${day(profile.cancelAt)} and the period paid for has run out. Nothing further will be billed.`,
    };
  }

  /*
   * A plan that costs nothing bills nothing. Giving somebody the product is a
   * subscription priced at $0, and a free subscriber must not be sent an
   * invoice for $0.00 every month nor have one posted to the ledger. The
   * schedule still moves, or the profile is due for ever.
   *
   * `null` is a different thing and is refused below: it means nobody ever
   * agreed a price.
   */
  if (profile.unitPriceCents === 0) {
    /*
     * Pay-for-what-you-use: no monthly fee, and a meter.
     *
     * A real arrangement, and the reason this is not simply "free". If anything
     * was used, the invoice is raised with the usage lines and no recurring
     * line — there is no monthly charge to put on it. Without this the schedule
     * would move on and the usage would never be billed at all, which is the
     * quietest way to give a product away.
     */
    const metered = context.usage ?? [];
    if (metered.length > 0) {
      return {
        action: "bill",
        periodStart,
        periodEnd,
        currency: profile.currency,
        note: `${context.plan?.name ?? profile.name ?? "Subscription"} — what was used up to ${day(periodStart)}`,
        lines: metered,
        schedule,
        says: `What was used up to ${day(periodStart)}. There is no charge for the subscription itself.`,
      };
    }
    return {
      action: "advance",
      schedule,
      says: "This subscription costs nothing, so no invoice is raised for it.",
    };
  }

  if (profile.unitPriceCents === null) {
    return {
      action: "refuse",
      reason: "no price was agreed for this subscription",
      says: "No price was ever agreed for this subscription, so nothing can be billed. Somebody has to set one.",
    };
  }

  if (profile.planItemId && !context.plan) {
    return {
      action: "refuse",
      reason: "the plan this subscription bills has been deleted",
      says: "The plan this subscription bills has been deleted, so nothing can be billed until it is put on another one.",
    };
  }

  const description = context.plan?.name ?? profile.name ?? "Subscription";
  const quantity = profile.quantity ?? 1;
  const taxRatePpm = profile.taxRatePpm ?? bpToPpm(profile.taxRateBp ?? 0);

  const usage = context.usage ?? [];
  return {
    action: "bill",
    periodStart,
    periodEnd,
    currency: profile.currency,
    note: periodNote(description, periodStart, periodEnd),
    lines: [
      {
        description,
        quantity,
        unitPriceCents: profile.unitPriceCents,
        taxRatePpm,
        taxDefinitionId: profile.taxDefinitionId,
        taxes: profile.taxes,
        unit: "subscription",
      },
      ...usage,
    ],
    schedule,
    says:
      usage.length === 0
        ? `${description} for ${day(periodStart)} to ${day(periodEnd)}.`
        : `${description} for ${day(periodStart)} to ${day(periodEnd)}, plus what was used up to ${day(periodStart)}.`,
  };
}

/**
 * Usage alone, for a subscription that is ending.
 *
 * The period a leaving customer has just finished has usage on it that no later
 * invoice would ever carry — the run stops the subscription and the month is
 * given away. So stopping raises a usage-only invoice when there is usage to
 * bill, with no recurring line, because there is no period ahead to charge for.
 *
 * Separate from `planInvoice` rather than a sixth action on it: the decision
 * about whether a subscription continues has already been made by then, and a
 * function that both stops something and bills it is two jobs in one answer.
 */
export function finalUsageInvoice(
  profile: Pick<PlannableProfile, "currency" | "nextRunAt" | "name">,
  usage: PlannedLine[],
  planName: string | null,
): {
  currency: string;
  note: string;
  lines: PlannedLine[];
  says: string;
} | null {
  if (usage.length === 0) return null;
  const what = planName ?? profile.name ?? "Subscription";
  return {
    currency: profile.currency,
    note: `${what} — what was used up to ${calendarDay(dayOf(profile.nextRunAt))}`,
    lines: usage,
    says: "A last invoice for what was used before this subscription ended.",
  };
}
