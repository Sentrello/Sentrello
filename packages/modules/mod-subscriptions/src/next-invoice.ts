import { and, db, eq, lte, schema } from "@sentrello/db";
import { dayIn, dayOf } from "@sentrello/db/day";
import { quotesGross } from "@sentrello/db/documents";
import { timezoneFor } from "@sentrello/db/timezone";
import { CATCH_UP_LIMIT, invoiceDatesFor } from "./billing";
import {
  type PlannedInvoice,
  type PlannedMoney,
  planInvoice,
  plannedTotals,
} from "./plan-invoice";
import { agreedTax, subscriberTax } from "./tax";
import { meteredInvoiceLine, meteredLines } from "./usage";
import type { TierWorking } from "./usage-tiers";

/**
 * What the next invoice will be, for one subscription and for tonight's run.
 *
 * Both exposures the design note asked for, answered by the same function the
 * run obeys — so what a customer is shown and what arrives cannot drift, which
 * a second implementation of "price times quantity, plus tax" eventually would.
 * It already would have: that second implementation is the one that multiplies,
 * and multiplying is wrong by the tax on every business that quotes gross.
 *
 * The reads a plan needs that a pure function must not do: the plan's name, the
 * business's timezone, and whether its prices contain the tax.
 */

export interface NextInvoice {
  profileId: string;
  /** What the subscriber calls it: the plan's name, or the profile's. */
  name: string;
  currency: string;
  /** Null unless something will actually be billed. */
  period: { from: Date; to: Date } | null;
  money: PlannedMoney | null;
  /** One sentence, written for a customer to read. */
  says: string;
  /** For an admin reading a run: `bill`, `wait`, `stop`, `advance`, `refuse`. */
  outcome: PlannedInvoice["action"];
  /**
   * What has been used so far, per meter, and the tier-by-tier working.
   *
   * Empty on a subscription with no meters, which is most of them. Part of
   * `money.totalCents` already — this is the breakdown, not an addition.
   */
  usage: {
    /** The charge's own name, which is what the invoice line says. */
    meter: string;
    /** What was counted, per meter: one charge may price several. */
    quantities: { unit: string; label: string; quantity: number }[];
    amountCents: number;
    workings: TierWorking[];
    from: Date;
    to: Date;
    billing: boolean;
    says: string;
    /** `subscription`, or the interval this charge settles on. */
    settles: string;
  }[];
}

/** One invoice tonight's run will raise. */
export interface TonightsInvoice {
  from: Date;
  to: Date;
  /** The days `raiseInvoice` will be handed, from the run's own rule. */
  issueDate: Date;
  dueDate: Date;
  money: PlannedMoney;
}

/** A subscription in tonight's run, with everything the run will raise for it. */
export interface TonightsRow extends NextInvoice {
  /**
   * Every invoice tonight, oldest first. One on an ordinary night; after a
   * lapse, one per missed period up to `CATCH_UP_LIMIT`. Empty unless billing.
   */
  invoices: TonightsInvoice[];
  /** Invoices still owed past tonight's cap, which the next night takes. */
  more: number;
}

/** The profile columns a plan needs, which is most of them. */
type Profile = typeof schema.recurringProfiles.$inferSelect;

type Claimed = Record<string, { to: Date; remainderMicros: number }>;

async function planFor(
  orgId: string,
  profile: Profile,
  now: Date,
  cache: { zone?: string | null; gross?: boolean },
  claimed?: Claimed,
): Promise<{
  next: NextInvoice;
  planned: PlannedInvoice;
  /** The usage the invoice carries, for the claims it would make. */
  billed: Awaited<ReturnType<typeof meteredLines>>;
}> {
  const [plan] = profile.planItemId
    ? await db
        .select({ name: schema.billableItems.name })
        .from(schema.billableItems)
        .where(
          and(
            eq(schema.billableItems.id, profile.planItemId),
            eq(schema.billableItems.organizationId, orgId),
          ),
        )
        .limit(1)
    : [];

  /*
   * Asked once per run rather than once per subscription. A business has one
   * timezone and one pricing convention, and tonight's run over two hundred
   * subscribers would otherwise ask four hundred times.
   */
  if (cache.zone === undefined) cache.zone = await timezoneFor(orgId);
  if (cache.gross === undefined) cache.gross = await quotesGross(orgId);

  /*
   * What has been used so far in the period we are living in.
   *
   * Which is exactly what the next invoice will charge for: usage is billed in
   * arrear, so the boundary at `nextRunAt` bills the period that closes there —
   * the one running now. So this figure is not an estimate of the invoice, it is
   * the invoice as it stands, and it will keep growing until the boundary.
   *
   * The screens say so rather than presenting it as final.
   */
  /*
   * Both kinds of meter, for a preview: one settling with the subscription and
   * one settling monthly are the same question to whoever is reading the screen
   * — "what am I on for" — even though they may reach different invoices.
   */
  const usage = await meteredLines(orgId, profile, profile.nextRunAt, {
    settling: "both",
    timezone: cache.zone,
    now,
    claimed,
  });
  /*
   * Only what is actually being invoiced counts towards the total. A period
   * under the plan's minimum is a balance accruing, not a line — adding it to
   * the figure would promise an invoice that is not coming yet, and leaving it
   * out of the screen altogether would hide money the customer owes.
   *
   * So the total carries the billable half and `usage` below carries both, each
   * saying which it is.
   */
  /*
   * And only what the renewal itself will carry. A charge on its own clock
   * whose boundary is the renewal day is on the renewal; one whose boundary
   * comes first is in the breakdown, saying when it settles, and is raised on
   * its own invoice, so it is not part of this one's figure.
   */
  /*
   * The tax the run will charge this subscriber, from where they are — so the
   * figure on the screen is the figure on the invoice.
   */
  const tax = await subscriberTax(orgId, profile.contactId, agreedTax(profile));
  const billed = usage.filter(
    (line) => line.settlement.bill && line.withRenewal,
  );
  const usageLines = billed.map((line) => meteredInvoiceLine(line, tax));

  const planned = planInvoice(
    { ...profile, ...tax },
    {
      now,
      timezone: cache.zone,
      plan: plan ?? null,
      usage: usageLines,
    },
  );

  const next: NextInvoice = {
    profileId: profile.id,
    name: plan?.name ?? profile.name ?? "Subscription",
    currency: profile.currency,
    period:
      planned.action === "bill"
        ? { from: planned.periodStart, to: planned.periodEnd }
        : null,
    money: plannedTotals(planned, { pricesIncludeTax: cache.gross }),
    says: planned.says,
    outcome: planned.action,
    /*
     * Named separately from the total, because a figure that is still moving
     * should say so. A customer reading "£34.00" wants to know which part of it
     * is a fixed fee they agreed to and which part depends on what they do for
     * the rest of the month.
     */
    usage: usage.map((line) => ({
      meter: line.charge.name,
      /*
       * One charge may price several meters, so the counts are per meter and the
       * amount belongs to the charge. A screen that showed one count against one
       * amount would be right about a single-meter charge and quietly wrong
       * about a bundle.
       */
      quantities: Object.entries(line.priced.quantities)
        .filter(([, q]) => q > 0)
        .map(([meterId, quantity]) => ({
          unit: line.charge.meters[meterId]?.unit ?? "unit",
          label: line.charge.meters[meterId]?.label ?? "",
          quantity,
        })),
      amountCents: line.priced.amountCents,
      workings: line.priced.workings,
      from: line.window.from,
      to: line.window.to,
      /** False where this is carrying rather than being invoiced. */
      billing: line.settlement.bill,
      /** Why, for a screen: under the minimum, inside the allowance, billed. */
      says: line.settlement.says,
      /** Whose clock it settles on — the subscription's, or the calendar's. */
      settles: line.charge.billEvery,
    })),
  };
  return { next, planned, billed };
}

/** One subscription's next invoice, as it stands today. */
export async function nextInvoiceFor(
  orgId: string,
  profile: Profile,
  now = new Date(),
): Promise<NextInvoice> {
  return (await planFor(orgId, profile, now, {})).next;
}

/**
 * Several at once, for a customer looking at everything they subscribe to.
 *
 * The timezone and the pricing convention belong to the business, so they are
 * asked once for the set rather than once per subscription — the difference
 * between two queries and two per row on a page somebody loads from an email.
 */
export async function nextInvoicesFor(
  orgId: string,
  profiles: Profile[],
  now = new Date(),
): Promise<NextInvoice[]> {
  const cache: { zone?: string | null; gross?: boolean } = {};
  const planned: NextInvoice[] = [];
  for (const profile of profiles) {
    planned.push((await planFor(orgId, profile, now, cache)).next);
  }
  return planned;
}

/**
 * Tonight's run: every subscription the nightly job would pick up, and what it
 * would do to each.
 *
 * The same `where` the run uses, deliberately — if this showed a different set
 * it would be a report about a job nobody runs. Due *by* the end of today
 * rather than by this instant, because that is the question somebody looking at
 * this screen in the morning is asking.
 */
export async function tonightsRun(
  orgId: string,
  upTo: Date,
): Promise<TonightsRow[]> {
  const due = await db
    .select()
    .from(schema.recurringProfiles)
    .where(
      and(
        eq(schema.recurringProfiles.organizationId, orgId),
        eq(schema.recurringProfiles.kind, "subscription"),
        eq(schema.recurringProfiles.active, true),
        lte(schema.recurringProfiles.nextRunAt, upTo),
      ),
    );

  const zone = await timezoneFor(orgId);
  const cache: { zone?: string | null; gross?: boolean } = { zone };
  const today = dayIn(upTo, zone);
  /*
   * The run's own test, per period: active, and its day come round where the
   * business is. The `where` above is a superset of it west of Greenwich, where
   * the end of today is already tomorrow in UTC.
   */
  const comeRound = (p: Profile) =>
    p.active && dayOf(p.nextRunAt).getTime() <= today.getTime();

  const rows: TonightsRow[] = [];
  for (const profile of due) {
    if (!comeRound(profile)) continue;
    /*
     * The run's catch-up loop, walked without writing: each period planned in
     * turn, the schedule stepped as the run would step it, and each period's
     * usage treated as claimed so the next one does not count it again. The cap
     * counts periods, as the run's does, not invoices.
     */
    let row: TonightsRow | null = null;
    let p: Profile | null = profile;
    const claimed: Claimed = {};
    for (let n = 0; p && n < CATCH_UP_LIMIT; n += 1) {
      if (n > 0 && !comeRound(p)) {
        p = null;
        break;
      }
      const { next, planned, billed } = await planFor(
        orgId,
        p,
        upTo,
        cache,
        claimed,
      );
      if (!row) row = { ...next, invoices: [], more: 0 };
      if (planned.action === "bill" && next.money) {
        row.invoices.push({
          from: planned.periodStart,
          to: planned.periodEnd,
          ...(await invoiceDatesFor(orgId, planned.periodStart, zone)),
          money: next.money,
        });
        for (const line of billed) {
          claimed[line.charge.id] = {
            to: line.window.to,
            remainderMicros: line.settlement.remainderMicros,
          };
        }
      }
      p =
        planned.action === "bill" || planned.action === "advance"
          ? { ...p, ...planned.schedule }
          : null;
    }

    /*
     * What the cap leaves for the next night. Counted with the pure planner and
     * no reads: past the first twelve periods the plan exists and the price is
     * set, so whether a period bills is the schedule's question alone.
     */
    // Known limit: a $0 plan billing only usage counts as no invoice here; read its readings if that ever matters.
    while (row && p && comeRound(p)) {
      const planned = planInvoice(p, {
        now: upTo,
        timezone: zone,
        plan: { name: "" },
      });
      if (planned.action !== "bill" && planned.action !== "advance") break;
      if (planned.action === "bill") row.more += 1;
      p = { ...p, ...planned.schedule };
    }
    if (row) rows.push(row);
  }
  return rows;
}
