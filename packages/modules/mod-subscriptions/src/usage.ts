import {
  type DbTx,
  and,
  asc,
  db,
  eq,
  gte,
  inArray,
  lt,
  schema,
} from "@sentrello/db";
import { moneyLocale } from "@sentrello/db/portal";
import {
  type Interval,
  anchorFrom,
  nextRun,
} from "@sentrello/db/subscriptions";
import type { PlannedLine } from "./plan-invoice";
import { meters, planUsage, readings, usagePeriods } from "./schema";
import type { SubscriberTax } from "./tax";
import {
  MICROS_PER_CENT,
  type Settlement,
  priceCost,
  settleUsage,
} from "./usage-pricing";
import {
  type ChargedUsage,
  type UsageCharging,
  priceCharge,
} from "./usage-tiers";
import {
  type UsageWindow,
  carriedPeriods,
  lastBoundaryIn,
  monthStartIn,
  usageWindow,
} from "./usage-window";

/**
 * What a subscription owes for what it used, between the pure arithmetic and the
 * invoice.
 *
 * Everything money-deciding is in `usage-tiers` and `usage-pricing`, and
 * everything date-deciding is in `usage-window`; this reads the rows those three
 * need and turns the answer into the invoice lines `raiseInvoice` takes. Kept
 * apart on purpose — those files are the ones worth reading twice, and a database
 * call in any of them would make them untestable without a business, a contact
 * and a plan.
 */

/** A usage charge on a plan, with the meters it prices. */
export interface PlanCharge {
  id: string;
  /** What it is called on the invoice. */
  name: string;
  charging: UsageCharging;
  /** What is included each period before anything is charged, in millionths. */
  includedMicros: number;
  /** Below this the period carries rather than being invoiced. */
  minimumCents: number;
  /** How many periods it may carry before it bills regardless. */
  carryPeriods: number;
  /** `subscription`, or an interval of its own. */
  billEvery: string;
  /** Every meter this charge prices, by id, for the words on the line. */
  meters: Record<string, { code: string; label: string; unit: string }>;
}

/** One charge for one window, ready to go on an invoice. */
export interface MeteredLine {
  charge: PlanCharge;
  window: UsageWindow;
  priced: ChargedUsage;
  /**
   * Whether this is being invoiced or carried, and why.
   *
   * A line that is not billing is a balance accruing, which the screens show and
   * the run leaves alone. Both callers need the same answer: the run acts on it
   * and the preview explains it.
   */
  settlement: Settlement;
  /** What the line will say. */
  description: string;
  /**
   * Whether this charge closes on the renewal day, so the renewal's invoice
   * carries it. Always true for a charge that settles with the subscription;
   * true for one on its own clock only when its boundary and the renewal are
   * the same day.
   */
  withRenewal: boolean;
}

/** What a plan charges for usage, with every meter each charge names. */
export async function chargesForPlan(
  orgId: string,
  planItemId: string | null,
): Promise<PlanCharge[]> {
  if (!planItemId) return [];
  const rows = await db
    .select()
    .from(planUsage)
    .where(
      and(
        eq(planUsage.organizationId, orgId),
        eq(planUsage.planItemId, planItemId),
      ),
    )
    .orderBy(asc(planUsage.name));
  if (rows.length === 0) return [];

  /*
   * Every meter any of these charges names, in one query.
   *
   * An archived meter is still read: archiving says "stop offering this", not
   * "forget what was used", and the readings for the period now closing were
   * taken while it was live. Dropping it here would give away the last period of
   * every meter a business retires, every time.
   */
  const named = [
    ...new Set(
      rows.flatMap((row) =>
        row.tiers.flatMap((tier) => [
          ...(tier.blocks ?? []).map((b) => b.meterId),
          ...(tier.limits ?? []).map((l) => l.meterId),
        ]),
      ),
    ),
  ];
  const known =
    named.length === 0
      ? []
      : await db
          .select({
            id: meters.id,
            code: meters.code,
            label: meters.label,
            unit: meters.unit,
          })
          .from(meters)
          .where(
            and(eq(meters.organizationId, orgId), inArray(meters.id, named)),
          );
  const byId = new Map(known.map((m) => [m.id, m]));

  return rows.map((row) => {
    const mine = [
      ...new Set(
        row.tiers.flatMap((tier) => [
          ...(tier.blocks ?? []).map((b) => b.meterId),
          ...(tier.limits ?? []).map((l) => l.meterId),
        ]),
      ),
    ].filter((id) => byId.has(id));

    return {
      id: row.id,
      name: row.name,
      charging: {
        measure:
          row.measure === "peak"
            ? ("peak" as const)
            : row.measure === "cost"
              ? ("cost" as const)
              : ("total" as const),
        pricing:
          row.pricing === "top_tier"
            ? ("top_tier" as const)
            : ("each_tier" as const),
        tiers: row.tiers,
      },
      includedMicros: row.includedMicros,
      minimumCents: row.minimumCents,
      carryPeriods: row.carryPeriods,
      billEvery: row.billEvery,
      meters: Object.fromEntries(
        mine.map((id) => {
          const meter = byId.get(id);
          return [
            id,
            {
              code: meter?.code ?? "",
              label: meter?.label ?? "",
              unit: meter?.unit ?? "unit",
            },
          ];
        }),
      ),
    };
  });
}

/**
 * Where this charge's newest settled period ended — the floor of the next window
 * — and what that period could not express in whole cents.
 *
 * Read as a maximum over the rows rather than with an ordered limit, because "the
 * latest one" is the question and a limit answers it only while the index says
 * what somebody assumed it said.
 */
async function lastBilledTo(
  orgId: string,
  profileId: string,
  planUsageId: string,
): Promise<{ to: Date | null; remainderMicros: number }> {
  const rows = await db
    .select({
      periodEnd: usagePeriods.periodEnd,
      remainderMicros: usagePeriods.remainderMicros,
    })
    .from(usagePeriods)
    .where(
      and(
        eq(usagePeriods.organizationId, orgId),
        eq(usagePeriods.profileId, profileId),
        eq(usagePeriods.planUsageId, planUsageId),
      ),
    );
  if (rows.length === 0) return { to: null, remainderMicros: 0 };
  const newest = rows.reduce((latest, row) =>
    row.periodEnd > latest.periodEnd ? row : latest,
  );
  return { to: newest.periodEnd, remainderMicros: newest.remainderMicros };
}

/** The words on the line: what was counted, and how much of it. */
function chargeInWords(
  charge: PlanCharge,
  priced: ChargedUsage,
  locale: string,
): string {
  const counted = Object.entries(priced.quantities).filter(([, q]) => q > 0);
  if (counted.length === 0) return `${charge.name} — none used`;
  const parts = counted.map(([meterId, quantity]) => {
    const unit = charge.meters[meterId]?.unit ?? "unit";
    /*
     * Grouped the way the business writes numbers. 1240000 on an invoice is a
     * number nobody reads correctly the first time, and a German supplier writes
     * 1.240.000 where an American one writes 1,240,000 — the seller's
     * convention, because two customers in two countries must not be shown
     * different spellings of the same bill.
     */
    const count = new Intl.NumberFormat(locale).format(quantity);
    return `${count} ${quantity === 1 ? unit : `${unit}s`}`;
  });
  return `${charge.name} — ${parts.join(", ")}`;
}

/**
 * What one subscription will be charged for usage at a boundary.
 *
 * A line per charge that has something to say. A charge with no readings in the
 * window is left out rather than charged nought — an invoice line for "API calls,
 * 0 calls, £0.00" is noise on a document somebody has to read, and the readings
 * list is where "did anything record" is answered.
 */
export async function meteredLines(
  orgId: string,
  profile: {
    id: string;
    planItemId: string | null;
    interval: string;
    intervalCount: number | null;
    nextRunAt: Date;
    startedAt: Date | null;
    trialEndsAt: Date | null;
    /** The day of the month it falls on; see `anchorFrom`. */
    anchorDay?: number | null;
  },
  /** The boundary being billed. The run's own period start. */
  periodStart: Date = profile.nextRunAt,
  options: {
    /**
     * Which charges to settle.
     *
     * - `subscription` — what the renewal on `periodStart` carries: every charge
     *   that settles with the subscription, and every charge on its own clock
     *   whose boundary falls on that same day. One invoice on the day, not two.
     * - `own` — the charges on a clock of their own, except one whose boundary
     *   is the day the subscription renews: the renewal carries that one.
     * - `final` — everything, up to `periodStart`, for a subscription that is
     *   stopping and has no later invoice to carry anything.
     * - `both` — a preview of all of it.
     *
     * Each window is still claimed once, in the database; this only decides who
     * asks first. Without the rule the renewal at 02:00 and the sweep at 03:00
     * raised two invoices on the first of the month for one customer.
     */
    settling?: "subscription" | "own" | "final" | "both";
    /** The business's timezone, for a charge settling on its own clock. */
    timezone?: string | null;
    now?: Date;
    /**
     * Claims a preview pretends have landed, by charge: what an earlier invoice
     * in the same night would have claimed. Without it the second period of a
     * catch-up counts the first period's readings again.
     */
    claimed?: Record<string, { to: Date; remainderMicros: number }>;
  } = {},
): Promise<MeteredLine[]> {
  const charges = await chargesForPlan(orgId, profile.planItemId);
  if (charges.length === 0) return [];

  const [org] = await db
    .select({ countryCode: schema.organizations.countryCode })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  const locale = moneyLocale(org?.countryCode ?? undefined);

  const settling = options.settling ?? "subscription";
  const now = options.now ?? new Date();
  const zone = options.timezone ?? null;
  const subscriptionStep = (at: Date) =>
    nextRun(
      at,
      profile.interval as Interval,
      profile.intervalCount ?? 1,
      anchorFrom(profile.anchorDay),
    );

  const lines: MeteredLine[] = [];
  for (const charge of charges) {
    const onOwnClock = charge.billEvery !== "subscription";
    if (settling === "own" && !onOwnClock) continue;

    /*
     * A charge on its own clock closes on its own boundary where the business is,
     * whatever the subscription bills on — so an annual subscriber settles usage
     * twelve times between two invoices for the subscription itself.
     *
     * Monthly is the one interval with a calendar boundary worth having of its
     * own; the others step from the subscription's anchor, which keeps a
     * quarterly usage charge in step with the quarters the business already bills
     * on rather than inventing new ones.
     */
    const step = onOwnClock
      ? (at: Date) => nextRun(at, charge.billEvery as Interval, 1)
      : subscriptionStep;
    const ownBoundary = (when: Date, where: string | null) =>
      charge.billEvery === "monthly"
        ? monthStartIn(when, where)
        : lastBoundaryIn(profile.startedAt ?? periodStart, step, when, where);
    /*
     * Whether the charge's own boundary is the renewal day. `periodStart` is a
     * day, so it is read in UTC, where its fields are that day.
     */
    const onRenewalDay =
      !onOwnClock ||
      ownBoundary(periodStart, null).getTime() === periodStart.getTime();
    const current = onOwnClock ? ownBoundary(now, zone) : periodStart;

    let withRenewal: boolean;
    if (settling === "subscription") {
      if (!onRenewalDay) continue;
      withRenewal = true;
    } else if (settling === "own") {
      // Today's boundary is the renewal's day: the renewal carries it.
      if (current.getTime() === periodStart.getTime()) continue;
      withRenewal = false;
    } else if (settling === "final") {
      withRenewal = true;
    } else {
      // A preview: with the renewal only when no boundary of its own comes first.
      withRenewal =
        !onOwnClock ||
        (onRenewalDay && step(current).getTime() >= periodStart.getTime());
    }

    const boundary = withRenewal ? periodStart : current;

    const floor =
      options.claimed?.[charge.id] ??
      (await lastBilledTo(orgId, profile.id, charge.id));
    const window = usageWindow({
      periodStart: boundary,
      lastBilledTo: floor.to,
      startedAt: profile.startedAt,
      trialEndsAt: profile.trialEndsAt,
    });
    if (window.empty) continue;

    const mine = Object.keys(charge.meters);
    if (mine.length === 0) continue;

    const taken = await db
      .select({
        meterId: readings.meterId,
        quantity: readings.quantity,
        amountMicros: readings.amountMicros,
      })
      .from(readings)
      .where(
        and(
          eq(readings.organizationId, orgId),
          eq(readings.profileId, profile.id),
          inArray(readings.meterId, mine),
          gte(readings.at, window.from),
          lt(readings.at, window.to),
        ),
      );
    if (taken.length === 0) continue;

    /*
     * Counted and peak charges go through the tiers; a cost charge adds up what
     * its readings say they cost. Either way the result becomes millionths, so
     * the allowance, the floor and the carried fraction are one arithmetic rather
     * than two that could round differently. Cents to millionths is exact.
     */
    let priced: ChargedUsage;
    let amountMicros: number;
    if (charge.charging.measure === "cost") {
      const quantities: Record<string, number> = {};
      for (const row of taken) {
        quantities[row.meterId] = (quantities[row.meterId] ?? 0) + row.quantity;
      }
      const cost = priceCost(
        taken.map((row) => ({
          quantity: row.quantity,
          amountMicros: row.amountMicros ?? 0,
        })),
      );
      priced = { quantities, amountCents: 0, workings: [] };
      amountMicros = cost.amountMicros;
    } else {
      const byMeter: Record<string, number[]> = {};
      for (const meterId of mine) byMeter[meterId] = [];
      for (const row of taken) byMeter[row.meterId]?.push(row.quantity);
      priced = priceCharge(charge.charging, byMeter);
      amountMicros = priced.amountCents * MICROS_PER_CENT;
    }

    const used = Object.values(priced.quantities).some((q) => q > 0);
    if (!used && amountMicros === 0) continue;

    const settlement = settleUsage({
      amountMicros,
      carriedMicros: floor.remainderMicros,
      includedMicros: charge.includedMicros,
      minimumCents: charge.minimumCents,
      carryExhausted:
        carriedPeriods(window.from, window.to, step) >= charge.carryPeriods,
    });

    lines.push({
      charge,
      window,
      priced: { ...priced, amountCents: settlement.amountCents },
      settlement,
      description: chargeInWords(charge, priced, locale),
      withRenewal,
    });
  }
  return lines;
}

/**
 * The invoice line a metered charge becomes.
 *
 * Quantity 1 at the whole amount, rather than the unit count at a unit price: the
 * amount came out of a tier table and there is no single price per unit that
 * multiplies back to it — a thousand minutes at £100.50 is not 1,000 × anything.
 * The counts are in the description, where a customer reads them, and the
 * tier-by-tier working is kept on the period row for when somebody asks.
 *
 * Tax is the recurring line's, resolved for the same subscriber: the usage is
 * the same supply, billed in arrear.
 */
export function meteredInvoiceLine(
  line: MeteredLine,
  tax: SubscriberTax,
): PlannedLine {
  const units = Object.values(line.charge.meters);
  return {
    description: line.description,
    quantity: 1,
    unitPriceCents: line.priced.amountCents,
    taxRatePpm: tax.taxRatePpm,
    taxDefinitionId: tax.taxDefinitionId,
    taxes: tax.taxes,
    /*
     * One charge may price several meters and a line cannot carry two units. The
     * meter's own word is the honest label where there is one of them — the
     * common case — and a bundle reads its counts out of the description.
     */
    unit: units.length === 1 ? (units[0]?.unit ?? "unit") : "usage",
  };
}

/**
 * Claim a window for a charge and record the working, inside the caller's
 * transaction.
 *
 * `UNIQUE (profile_id, plan_usage_id, period_start)` is what makes a window
 * billable once — in the database, under concurrency, after a crash, for ever.
 * Written in the same transaction as the invoice, so a row exists if and only if
 * the invoice does; the other order leaves a claim with no invoice, and both
 * answers to that are wrong.
 */
export async function claimUsage(
  tx: DbTx,
  orgId: string,
  profileId: string,
  line: MeteredLine,
): Promise<{ id: string } | null> {
  /*
   * A carried period is not claimed, and that is the whole of carry-forward.
   *
   * Leaving the window unclaimed leaves its readings inside the next window, so
   * the next period counts both and there is no second ledger to keep in step
   * with the first. Claiming it and remembering an amount somewhere else is the
   * arrangement that eventually disagrees with itself.
   */
  if (!line.settlement.bill) return null;

  const [claimed] = await tx
    .insert(usagePeriods)
    .values({
      organizationId: orgId,
      profileId,
      planUsageId: line.charge.id,
      periodStart: line.window.from,
      periodEnd: line.window.to,
      quantities: line.priced.quantities,
      amountCents: line.priced.amountCents,
      remainderMicros: line.settlement.remainderMicros,
      workings: line.priced.workings,
    })
    .onConflictDoNothing()
    .returning({ id: usagePeriods.id });
  return claimed ?? null;
}

/** Tie the claims to the invoice they went onto. */
export async function markUsageInvoiced(
  tx: DbTx,
  orgId: string,
  ids: string[],
  invoiceId: string,
): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(usagePeriods)
    .set({ invoiceId })
    .where(
      and(
        inArray(usagePeriods.id, ids),
        eq(usagePeriods.organizationId, orgId),
      ),
    );
}
