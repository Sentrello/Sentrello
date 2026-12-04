import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  type DbTx,
  and,
  db,
  desc,
  eq,
  gt,
  lte,
  schema,
  sql,
} from "@sentrello/db";
import { RATE_SCALE, rateOn, toBaseCents } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { raiseInvoice } from "@sentrello/db/documents";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { RATE_SCALE_PPM, bpToPpm } from "@sentrello/db/money";
import {
  asIdOrNothing,
  asStoredCents,
  asWholeNumber,
  fits,
} from "@sentrello/db/request-values";
import { isBillingInterval } from "@sentrello/db/subscriptions";
import { timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { chargeInvoice, optOutSet, optedOut } from "./autopay";
import type { ModuleOnly } from "./helpers";
import { planChanges, subscriptionSettings } from "./schema";
import {
  type SubscriberTax,
  agreedTax,
  subscriberTax,
  taxAccountOf,
} from "./tax";

/**
 * Changing what somebody pays in the middle of a period they have paid for.
 *
 * Every subscription business runs into the same question the first time a
 * customer upgrades on the 11th: charge the difference now, or let the change
 * land at the next renewal? Both answers are defensible, and which one is
 * right depends on the business — a wash club moving somebody from two washes
 * a month to four would rather collect today; an agency on a retainer would
 * rather not put an unexpected line on a card it charges monthly.
 *
 * So the business decides, once, in its own settings and in its own words,
 * and every change afterwards follows that decision. **The default is next
 * period**, because it is the answer that cannot surprise anybody: nothing is
 * charged that the customer did not just agree to, and the period they are in
 * is the one they already paid for.
 *
 * ## What "immediate" actually moves
 *
 * The remaining whole days of the period, both ways at once:
 *
 *   - the days they will now have on the **new** terms are charged, and
 *   - the days they paid for on the **old** terms and will not use are
 *     credited back.
 *
 * Whichever is larger decides the direction. An upgrade is a net charge and
 * becomes **one invoice with two lines** through the platform's own
 * `raiseInvoice` — the same function, the same numbering, the same ledger
 * entry every other invoice in the product gets. Subscriptions does not own
 * invoicing and does not grow a second copy of it here.
 *
 * A downgrade is a net credit, and **is credited to the customer's account,
 * not refunded**. That is the platform's existing primitive for money a
 * business owes a customer (`@sentrello/db/customer-credit`, the
 * `Customer Credits` liability in the chart of accounts), and it is the right
 * default for a subscription: the customer is still a customer, there is
 * another invoice coming, and putting the money back on a card costs the
 * business a fee to hand back money it is about to ask for again. The credit
 * is spent automatically on their next subscription invoice, before the card
 * is charged — see `runAutopay`. A business that genuinely wants to refund
 * has the Money module's refund path for that, on purpose.
 *
 * ## Tax is prorated, and is not a special case
 *
 * Tax follows the taxable amount, because that is what tax is. Both halves
 * carry the rate that was actually charged for them — the new terms at the
 * new plan's rate, the unused days at the rate frozen onto the subscription
 * when it was sold — and each is rounded on its own line, exactly as
 * `documentTotals` rounds every other document in the product. That is the
 * correct treatment in all four markets we sell in:
 *
 *   - **US** — sales tax is due on the amount actually charged; reducing the
 *     charge reduces the tax, and each state's figure is read from the
 *     document it was charged on.
 *   - **Canada** — GST/HST, PST and QST are all a percentage of
 *     consideration, and the CRA permits rounding per invoice line, which is
 *     what happens here. QST's 9.975% is exact in millionths (99,750) and
 *     survives the proration arithmetic unrounded until the final cent.
 *   - **UK and EU** — VAT is adjusted in the period the change is made; an
 *     upgrade's extra consideration carries output VAT, and a downgrade's
 *     credit reverses the VAT already accounted for on the days not supplied.
 *
 * The one thing deliberately not done: the module does not re-read the tax
 * *definition* for the unused days. A rate change between the sale and the
 * change would restate a supply that was already invoiced at the old rate,
 * which is a correction, not a proration.
 */

export const PRORATION_POLICIES = ["next_period", "immediate"] as const;
export type ProrationPolicy = (typeof PRORATION_POLICIES)[number];

/**
 * Next period, until a business says otherwise.
 *
 * The answer that cannot surprise a subscriber, and the answer a business
 * that never opens these settings would have chosen if asked.
 */
export const PRORATION_DEFAULT: ProrationPolicy = "next_period";

export const isProrationPolicy = (v: unknown): v is ProrationPolicy =>
  typeof v === "string" &&
  (PRORATION_POLICIES as readonly string[]).includes(v);

export async function prorationPolicyFor(
  orgId: string,
): Promise<ProrationPolicy> {
  const [row] = await db
    .select({ prorationPolicy: subscriptionSettings.prorationPolicy })
    .from(subscriptionSettings)
    .where(eq(subscriptionSettings.organizationId, orgId))
    .limit(1);
  return isProrationPolicy(row?.prorationPolicy)
    ? row.prorationPolicy
    : PRORATION_DEFAULT;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of the day an instant falls in. */
function startOfDay(at: Date): Date {
  const d = new Date(at);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/**
 * Whole days, counted in UTC, and that is the whole of the calendar
 * arithmetic.
 *
 * Days rather than seconds because that is the unit a customer can check: "20
 * of the 31 days you paid for" is a sentence somebody can argue with, and
 * seconds would make the same change come out a cent differently depending on
 * what time of day somebody clicked. Counting real days between the period's
 * own boundaries also makes February and a leap year correct without knowing
 * they exist — a monthly period from 1 February 2028 to 1 March 2028 is 29
 * days because those two dates are 29 days apart.
 *
 * The day the change is made counts as remaining: the customer has the new
 * terms for the rest of today.
 */
export function remainingDays(
  periodStart: Date,
  periodEnd: Date,
  changeAt: Date,
): { daysTotal: number; daysRemaining: number } {
  const daysTotal = Math.max(
    1,
    Math.round((periodEnd.getTime() - periodStart.getTime()) / DAY_MS),
  );
  const remaining = Math.round(
    (periodEnd.getTime() - startOfDay(changeAt).getTime()) / DAY_MS,
  );
  return {
    daysTotal,
    daysRemaining: Math.min(daysTotal, Math.max(0, remaining)),
  };
}

export interface ProratedSide {
  /** Price × quantity for a whole period, before proration. */
  lineCents: number;
  taxRatePpm: number;
}

export interface Prorated {
  daysTotal: number;
  daysRemaining: number;
  /** Net charge for the remaining days on the new terms. */
  newChargeCents: number;
  /** Net credit for the remaining days already paid for on the old terms. */
  unusedCents: number;
  /** Signed, net of tax. Positive is owed to the business. */
  netCents: number;
  /** Signed. The two sides are rounded apart, per line, as every document is. */
  taxCents: number;
  /** Signed. Positive is charged now; negative is credited to the customer. */
  totalCents: number;
}

/**
 * The arithmetic, in integers, with nothing in the room but numbers.
 *
 * Both sides are rounded exactly as `documentTotals` will round them on the
 * invoice this produces — per line, on the signed amount — so the figure
 * quoted to the customer and the figure on the document they receive are the
 * same cents and cannot drift apart. The credit line is negative there, so it
 * is negative here too: `Math.round` breaks ties towards positive infinity,
 * and computing the credit's tax from a positive number would disagree with
 * the invoice by a cent on exactly the halves where it matters.
 */
export function prorate(input: {
  periodStart: Date;
  periodEnd: Date;
  changeAt: Date;
  from: ProratedSide;
  to: ProratedSide;
}): Prorated {
  const { daysTotal, daysRemaining } = remainingDays(
    input.periodStart,
    input.periodEnd,
    input.changeAt,
  );
  const share = (cents: number) =>
    Math.round((cents * daysRemaining) / daysTotal);

  const newChargeCents = share(input.to.lineCents);
  const unusedCents = share(input.from.lineCents);
  const newTax = Math.round(
    (newChargeCents * input.to.taxRatePpm) / RATE_SCALE_PPM,
  );
  // The credit as the invoice states it: a negative line, taxed negative.
  const unusedTax = Math.round(
    (-unusedCents * input.from.taxRatePpm) / RATE_SCALE_PPM,
  );

  const netCents = newChargeCents - unusedCents;
  const taxCents = newTax + unusedTax;
  return {
    daysTotal,
    daysRemaining,
    newChargeCents,
    unusedCents,
    netCents,
    taxCents,
    totalCents: netCents + taxCents,
  };
}

// ---------------------------------------------------------------------------
// What is being changed to
// ---------------------------------------------------------------------------

/** A plan as the catalogue holds it, or nothing if this is not one. */
export async function planFor(orgId: string, planItemId: string) {
  const [plan] = await db
    .select()
    .from(schema.billableItems)
    .where(
      and(
        eq(schema.billableItems.id, planItemId),
        eq(schema.billableItems.organizationId, orgId),
      ),
    )
    .limit(1);
  return plan ?? null;
}

/**
 * The rate a named tax charges, in millionths. A definition older than the
 * millionths column reads as `rateBp × 100`, the identical rate.
 */
export async function rateFor(
  orgId: string,
  taxDefinitionId: string | null,
): Promise<number> {
  if (!taxDefinitionId) return 0;
  const [tax] = await db
    .select({
      rateBp: schema.taxDefinitions.rateBp,
      ratePpm: schema.taxDefinitions.ratePpm,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.id, taxDefinitionId),
        eq(schema.taxDefinitions.organizationId, orgId),
      ),
    )
    .limit(1);
  return tax ? (tax.ratePpm ?? bpToPpm(tax.rateBp)) : 0;
}

type Profile = typeof schema.recurringProfiles.$inferSelect;

export interface ChangeTarget {
  planItemId: string | null;
  name: string | null;
  unitPriceCents: number;
  quantity: number;
  taxRatePpm: number;
  taxDefinitionId: string | null;
  /** Set only when a plan change brings a new billing period with it. */
  interval: string | null;
  intervalCount: number | null;
}

/**
 * What the subscription would look like after this change, resolved once and
 * used by both the quote and the change itself — so the figure somebody was
 * shown is arithmetic on the same row the change writes, not a second guess
 * at it.
 */
export async function resolveTarget(
  orgId: string,
  profile: Profile,
  body: { planItemId?: unknown; unitPriceCents?: unknown; quantity?: unknown },
): Promise<ChangeTarget | { error: string }> {
  let planItemId = profile.planItemId;
  let name = profile.name;
  let unitPriceCents = profile.unitPriceCents ?? 0;
  let taxDefinitionId = profile.taxDefinitionId;
  let taxRatePpm = profile.taxRatePpm ?? bpToPpm(profile.taxRateBp ?? 0);
  let interval: string | null = null;
  let intervalCount: number | null = null;

  const askedPlan = asIdOrNothing(body.planItemId, "planItemId");
  if (askedPlan) {
    const plan = await planFor(orgId, askedPlan);
    if (!plan) return { error: "unknown plan" };
    // Nobody moves onto a withdrawn plan; whoever is already on it stays, and
    // naming it again with the rest of a change is not a move.
    if (!plan.active && plan.id !== profile.planItemId) {
      return { error: "that plan has been withdrawn" };
    }
    planItemId = plan.id;
    name = plan.name;
    if (body.unitPriceCents === undefined) {
      unitPriceCents = plan.unitPriceCents;
    }
    taxDefinitionId = plan.taxDefinitionId;
    taxRatePpm = await rateFor(orgId, plan.taxDefinitionId);
    if (isBillingInterval(plan.billingInterval)) {
      interval = plan.billingInterval;
      intervalCount = plan.billingIntervalCount;
    }
  }

  if (body.unitPriceCents !== undefined) {
    const price = asStoredCents(body.unitPriceCents, "unitPriceCents");
    if (!Number.isInteger(price) || price < 0) {
      return { error: "the price must be a whole number of cents" };
    }
    unitPriceCents = price;
  }

  let quantity = profile.quantity ?? 1;
  if (body.quantity !== undefined) {
    const asked = asWholeNumber(body.quantity, "quantity");
    if (!Number.isInteger(asked) || asked < 1) return { error: "how many?" };
    quantity = asked;
  }
  // Each figure can fit and the invoice they make not; see the create route.
  fits(unitPriceCents * quantity, "unitPriceCents × quantity");

  return {
    planItemId,
    name,
    unitPriceCents,
    quantity,
    taxRatePpm,
    taxDefinitionId,
    interval,
    intervalCount,
  };
}

/**
 * The tax on each side of a change, resolved where the subscriber is: the old
 * terms from what the subscription carried, the new from the plan it moves to.
 */
async function changeTaxes(
  orgId: string,
  profile: Profile,
  target: ChangeTarget,
): Promise<{ from: SubscriberTax; to: SubscriberTax }> {
  return {
    from: await subscriberTax(orgId, profile.contactId, agreedTax(profile)),
    to: await subscriberTax(orgId, profile.contactId, target),
  };
}

/** The columns a change writes onto the subscription. */
export function targetPatch(target: ChangeTarget): Record<string, unknown> {
  return {
    planItemId: target.planItemId,
    name: target.name,
    unitPriceCents: target.unitPriceCents,
    quantity: target.quantity,
    taxDefinitionId: target.taxDefinitionId,
    taxRatePpm: target.taxRatePpm,
    // Millionths are the truth; the basis-point column keeps the nearest
    // whole figure for anything still reading it.
    taxRateBp: Math.round(target.taxRatePpm / 100),
    ...(target.interval
      ? { interval: target.interval, intervalCount: target.intervalCount }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// The quote
// ---------------------------------------------------------------------------

/** The period the subscriber is in the middle of, as the scheduler billed it. */
export async function currentPeriod(
  orgId: string,
  profileId: string,
  now: Date,
): Promise<{ start: Date; end: Date; invoiceId: string | null } | null> {
  const [row] = await db
    .select({
      start: schema.recurringPeriods.periodStart,
      end: schema.recurringPeriods.periodEnd,
      invoiceId: schema.recurringPeriods.invoiceId,
    })
    .from(schema.recurringPeriods)
    .where(
      and(
        eq(schema.recurringPeriods.organizationId, orgId),
        eq(schema.recurringPeriods.profileId, profileId),
        lte(schema.recurringPeriods.periodStart, now),
        gt(schema.recurringPeriods.periodEnd, now),
      ),
    )
    .orderBy(desc(schema.recurringPeriods.periodStart))
    .limit(1);
  return row ?? null;
}

export interface ProrationQuote {
  /** What this business chose, in its settings. */
  policy: ProrationPolicy;
  /** What will actually happen to this change, which can differ — see below. */
  when: ProrationPolicy;
  effectiveAt: string;
  currency: string;
  from: { name: string | null; unitPriceCents: number; quantity: number };
  to: { name: string | null; unitPriceCents: number; quantity: number };
  period: {
    start: string;
    end: string;
    daysTotal: number;
    daysRemaining: number;
  } | null;
  /** Net credit for the days paid for on the old terms and not used. */
  unusedCents: number;
  /** Net charge for the remaining days on the new terms. */
  newChargeCents: number;
  netCents: number;
  taxCents: number;
  /** Signed. Positive is charged now, negative is credited to the account. */
  totalCents: number;
  chargeNowCents: number;
  creditNowCents: number;
  renewal: {
    onDate: string;
    unitPriceCents: number;
    quantity: number;
    netCents: number;
    taxCents: number;
    totalCents: number;
  };
  /** The change in sentences, for the screen and for the invoice's own note. */
  says: string[];
}

const amount = (cents: number, currency: string) =>
  `${(Math.abs(cents) / 100).toFixed(2)} ${currency}`;

const on = (d: Date) => d.toISOString().slice(0, 10);

/**
 * What the subscriber is agreeing to, before anybody agrees to it.
 *
 * Nothing here writes. The screen asks for this, shows it, and only then
 * sends the change — because a plan change that silently charges a card is
 * the bug, not the feature.
 */
export async function quoteChange(
  orgId: string,
  profile: Profile,
  target: ChangeTarget,
  now: Date,
  policy: ProrationPolicy,
): Promise<ProrationQuote> {
  const currency = profile.currency;
  const fromLine = (profile.unitPriceCents ?? 0) * (profile.quantity ?? 1);
  const toLine = target.unitPriceCents * target.quantity;
  /*
   * Both halves taxed where the subscriber is, the way the run taxes the
   * renewal — so the days given back come off at the rate they were charged.
   */
  const { from: fromTax, to: toTax } = await changeTaxes(
    orgId,
    profile,
    target,
  );
  const fromRate = fromTax.taxRatePpm;

  /*
   * Today where the business is, because a period's ends are days. The
   * instant read as its UTC day: a change at eight in the evening in New York
   * counted from tomorrow, a day short, and on the last evening of a period
   * found no period at all.
   */
  const today = dayIn(now, await timezoneFor(orgId));
  const period =
    policy === "immediate"
      ? await currentPeriod(orgId, profile.id, today)
      : null;
  const sums = period
    ? prorate({
        periodStart: period.start,
        periodEnd: period.end,
        changeAt: today,
        from: { lineCents: fromLine, taxRatePpm: fromRate },
        to: { lineCents: toLine, taxRatePpm: toTax.taxRatePpm },
      })
    : null;

  /**
   * Immediate is what the business asked for; next period is what actually
   * happens when there is nothing to prorate — no period has been billed yet
   * (a trial, or a subscription that has not run), or the change lands on the
   * renewal boundary itself, where the days remaining are zero and the next
   * invoice is the change. Saying so on the quote is the honest answer; a
   * screen claiming "charged today" and then charging nothing is the same
   * class of surprise as charging without saying.
   */
  const moves = sums !== null && sums.totalCents !== 0;
  const when: ProrationPolicy = moves ? "immediate" : "next_period";

  const renewalNet = toLine;
  const renewalTax = Math.round(
    (renewalNet * toTax.taxRatePpm) / RATE_SCALE_PPM,
  );

  const says: string[] = [];
  const what =
    target.name && target.name !== profile.name
      ? `Moving from ${profile.name ?? "the current plan"} to ${target.name}`
      : "Changing what this subscription bills";
  says.push(
    `${what}: ${amount(fromLine, currency)} to ${amount(toLine, currency)} a period.`,
  );
  if (when === "immediate" && sums && period) {
    says.push(
      sums.totalCents > 0
        ? `${amount(sums.totalCents, currency)} is charged today for the ${sums.daysRemaining} days left of the ${sums.daysTotal}-day period, less what was already paid for them.`
        : `${amount(sums.totalCents, currency)} goes onto this account as credit for the ${sums.daysRemaining} days left of the ${sums.daysTotal}-day period, and comes off the next invoice. Nothing is refunded.`,
    );
  } else {
    says.push(
      `Nothing is charged today. The new price applies from ${on(profile.nextRunAt)}.`,
    );
  }
  says.push(
    `On ${on(profile.nextRunAt)} the renewal is ${amount(renewalNet + renewalTax, currency)}.`,
  );

  return {
    policy,
    when,
    effectiveAt: (moves ? now : profile.nextRunAt).toISOString(),
    currency,
    from: {
      name: profile.name,
      unitPriceCents: profile.unitPriceCents ?? 0,
      quantity: profile.quantity ?? 1,
    },
    to: {
      name: target.name,
      unitPriceCents: target.unitPriceCents,
      quantity: target.quantity,
    },
    period: period
      ? {
          start: period.start.toISOString(),
          end: period.end.toISOString(),
          daysTotal: sums?.daysTotal ?? 0,
          daysRemaining: sums?.daysRemaining ?? 0,
        }
      : null,
    unusedCents: moves ? (sums?.unusedCents ?? 0) : 0,
    newChargeCents: moves ? (sums?.newChargeCents ?? 0) : 0,
    netCents: moves ? (sums?.netCents ?? 0) : 0,
    taxCents: moves ? (sums?.taxCents ?? 0) : 0,
    totalCents: moves ? (sums?.totalCents ?? 0) : 0,
    chargeNowCents: moves ? Math.max(0, sums?.totalCents ?? 0) : 0,
    creditNowCents: moves ? Math.max(0, -(sums?.totalCents ?? 0)) : 0,
    renewal: {
      onDate: profile.nextRunAt.toISOString(),
      unitPriceCents: target.unitPriceCents,
      quantity: target.quantity,
      netCents: renewalNet,
      taxCents: renewalTax,
      totalCents: renewalNet + renewalTax,
    },
    says,
  };
}

// ---------------------------------------------------------------------------
// Moving the money
// ---------------------------------------------------------------------------

/**
 * The key a change is claimed under.
 *
 * Derived from the change rather than supplied by the caller, so nothing has
 * to be threaded through a browser to be safe: a double-clicked confirm, a
 * retried request and two tabs open on the same subscription all compute the
 * identical key and the second one finds the slot taken. What it names is
 * "this subscription's next change, to these terms, in this period".
 *
 * The ordinal — how many changes the subscription had already made — is what
 * tells a retry from a new decision. Without it the key said only "to these
 * terms, in this period", so Standard → Premium → Standard → Premium in one
 * month found the third move's slot taken by the first and charged nothing
 * for it: the subscriber was on Premium for the rest of the month having
 * been credited back for it. A retry was read against the same count and
 * meets its own slot; a fresh move counts the one before it.
 */
export function changeKey(
  target: ChangeTarget,
  periodStart: Date | null,
  ordinal: number,
): string {
  return [
    target.planItemId ?? "-",
    target.unitPriceCents,
    target.quantity,
    periodStart ? periodStart.toISOString() : "-",
    `#${ordinal}`,
  ].join(":");
}

/** A posting, put on whichever side its sign calls for. */
const side = (accountId: string, cents: number) =>
  cents >= 0
    ? { accountId, debitCents: cents }
    : { accountId, creditCents: -cents };

export interface AppliedChange {
  when: ProrationPolicy;
  /** The invoice raised for a change the customer owes for. */
  invoiceId: string | null;
  /** What went onto their account for a change we owe them for. */
  creditCents: number;
  /** Whether the invoice was collected from a card on file there and then. */
  charged: boolean;
  /** Set when an identical change had already been made. */
  repeated: boolean;
}

/**
 * Make the change's money move, exactly once.
 *
 * Called after the subscription row itself has been updated, because the row
 * is what the scheduler bills and the money here is only about the period
 * already paid for. Both halves are claimed by the same row first, so a
 * second attempt at the same change finds it taken.
 */
export async function applyProration(
  orgId: string,
  profile: Profile,
  target: ChangeTarget,
  quote: ProrationQuote,
  now: Date,
  /**
   * On the crediting path, the subscription's own move, made in the same
   * commit as the credit. Answers false when somebody else moved it first,
   * and then nothing is credited. See `changeTerms`.
   */
  claimTerms?: (tx: DbTx) => Promise<boolean>,
): Promise<AppliedChange> {
  const nothing: AppliedChange = {
    when: quote.when,
    invoiceId: null,
    creditCents: 0,
    charged: false,
    repeated: false,
  };
  if (quote.when !== "immediate" || quote.totalCents === 0) return nothing;

  const period = quote.period
    ? { start: new Date(quote.period.start), end: new Date(quote.period.end) }
    : null;
  const [made] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(planChanges)
    .where(
      and(
        eq(planChanges.organizationId, orgId),
        eq(planChanges.profileId, profile.id),
      ),
    );
  const key = changeKey(target, period?.start ?? null, made?.n ?? 0);

  /** The claim's own columns, taken at the moment the change was decided. */
  const claimed = {
    organizationId: orgId,
    profileId: profile.id,
    key,
    when: "immediate" as const,
    fromUnitPriceCents: profile.unitPriceCents ?? 0,
    fromQuantity: profile.quantity ?? 1,
    toUnitPriceCents: target.unitPriceCents,
    toQuantity: target.quantity,
    netCents: quote.netCents,
    taxCents: quote.taxCents,
    totalCents: quote.totalCents,
  };
  /** The unique slot both paths claim, and the one that decides a repeat. */
  const slot = { target: [planChanges.profileId, planChanges.key] };

  const currency = profile.currency;
  const days = `${quote.period?.daysRemaining ?? 0} of ${quote.period?.daysTotal ?? 0} days`;

  if (quote.totalCents > 0) {
    /*
     * The unique slot is the claim, in the database, where it survives a
     * crash and two workers. Taken before anything is raised, and on this
     * path deliberately never taken over: a claim whose money never landed is
     * visible on the subscription for a person to settle, and finishing it
     * automatically would mean raising an invoice we cannot prove was not
     * already raised.
     */
    const [claim] = await db
      .insert(planChanges)
      .values(claimed)
      .onConflictDoNothing(slot)
      .returning();
    if (!claim) return { ...nothing, repeated: true };

    // ---- They owe the difference: one invoice, two lines -----------------
    const taxes = await changeTaxes(orgId, profile, target);
    const lines = [
      {
        description: `${target.name ?? "Subscription"} — ${days}`,
        quantity: 1,
        unitPriceCents: quote.newChargeCents,
        taxRatePpm: taxes.to.taxRatePpm,
        taxDefinitionId: taxes.to.taxDefinitionId,
        taxes: taxes.to.taxes,
        unit: "subscription",
      },
    ];
    if (quote.unusedCents > 0) {
      lines.push({
        description: `Less unused ${days} of ${profile.name ?? "the previous plan"}`,
        quantity: 1,
        unitPriceCents: -quote.unusedCents,
        taxRatePpm: taxes.from.taxRatePpm,
        taxDefinitionId: taxes.from.taxDefinitionId,
        taxes: taxes.from.taxes,
        unit: "subscription",
      });
    }
    const invoice = await raiseInvoice(orgId, {
      contactId: profile.contactId,
      currency,
      notes: quote.says.join(" "),
      lines,
    });
    if (!invoice) throw new Error("the proration invoice raised no document");
    await db
      .update(planChanges)
      .set({ state: "applied", invoiceId: invoice.id, appliedAt: now })
      .where(
        and(
          eq(planChanges.organizationId, orgId),
          eq(planChanges.id, claim.id),
        ),
      );

    /*
     * Collected the way every other subscription invoice is: the card on
     * file, through the one charging path, under its own attempt slot. A
     * subscription that bills by invoice — or has no card — simply gets the
     * invoice and its pay link, which is what "by invoice" means.
     */
    // Against the plan they are now on, not the one they left.
    const outs = await optOutSet(orgId);
    if (optedOut(outs, { id: profile.id, planItemId: target.planItemId })) {
      return {
        when: "immediate",
        invoiceId: invoice.id,
        creditCents: 0,
        charged: false,
        repeated: false,
      };
    }
    const result = await chargeInvoice({
      orgId,
      profile,
      invoice,
      attemptKey: `plan-change:${claim.id}`,
      now,
      mailer: mailConfigured() ? emailAdapter() : null,
    });
    return {
      when: "immediate",
      invoiceId: invoice.id,
      creditCents: 0,
      charged: result.outcome === "charged",
      repeated: false,
    };
  }

  // ---- We owe them: credit on the account, never a refund ----------------
  const rate = (await rateOn(orgId, currency, now)) ?? RATE_SCALE;
  const creditBase = toBaseCents(-quote.totalCents, rate);
  const taxBase = toBaseCents(-quote.taxCents, rate);
  const netBase = creditBase - taxBase;

  const { from: fromTax } = await changeTaxes(orgId, profile, target);
  const [income, taxPayable, held] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.salesIncome),
    taxAccountOf(orgId, fromTax.taxDefinitionId),
    ensureAccount(orgId, CORE_ACCOUNTS.customerCredits),
  ]);
  /*
   * The sale's entry, partly unwound: income and the tax already accounted
   * for on days that will not be supplied come back off, and what the
   * business now owes the customer is a liability until it is spent. No cash
   * moves — that is the whole point of crediting rather than refunding.
   *
   * The tax comes off the account the renewal credited it to: a US or
   * Canadian named tax has its own, anything else is the shared Tax Payable.
   * It went to the shared account whatever the tax was, so a downgrade in
   * Texas took Texas tax off the account nobody's return reads.
   *
   * Known limit: one account, the days given back's. The new days' tax shares
   * it, which is exact while both halves resolve to the same tax — the same
   * subscriber at the same address, which a plan change is.
   */
  /*
   * The claim, the entry and the credit, or none of the three.
   *
   * These were three separate commits, and every gap between them lost money
   * in a direction nobody would notice. A posting that threw left the claim
   * taken and the credit unwritten — and on the charging path a claim is
   * deliberately never taken over, so the customer's own money simply stopped
   * existing, with a row on the subscription as the only trace. A credit
   * written and a claim never marked applied reads as unsettled forever.
   *
   * One transaction removes the gaps instead of guarding them, and the claim
   * belongs inside it here. Nothing outside the database happens on this
   * path: no invoice is raised, no card is touched, no provider is asked. So
   * a failure genuinely leaves nothing behind, and the next attempt is a
   * first attempt — while two workers arriving together still meet the unique
   * slot, the second one blocking until the first commits or rolls back.
   *
   * The movement row is written here rather than through
   * `recordCreditMovement` only because that helper has no transaction seam;
   * it is the same insert against the same table, and it is the subsidiary
   * ledger behind the `Customer Credits` posting.
   */
  let claimId: string | null = null;
  await db.transaction(async (tx) => {
    if (claimTerms && !(await claimTerms(tx))) return;
    const [claim] = await tx
      .insert(planChanges)
      .values({
        ...claimed,
        state: "applied",
        creditCents: creditBase,
        appliedAt: now,
      })
      .onConflictDoNothing(slot)
      .returning();
    if (!claim) return;
    claimId = claim.id;
    await postJournalEntry(
      orgId,
      `Plan change credit for ${profile.name ?? "a subscription"}`,
      `subscription-plan-change:${claim.id}`,
      [
        side(income, netBase),
        side(taxPayable, taxBase),
        side(held, -creditBase),
      ],
      now,
      { tx },
    );
    await tx.insert(schema.customerCredits).values({
      organizationId: orgId,
      contactId: profile.contactId,
      cents: creditBase,
      reason: `Unused ${days} of ${profile.name ?? "a subscription"}`,
    });
  });
  if (!claimId) return { ...nothing, repeated: true };

  return {
    when: "immediate",
    invoiceId: null,
    creditCents: creditBase,
    charged: false,
    repeated: false,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerProration(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** What this business does about a change made mid-period. */
  ctx.app.get(
    "/api/subscriptions/proration/settings",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        policy: await prorationPolicyFor(orgId),
        default: PRORATION_DEFAULT,
        policies: PRORATION_POLICIES,
      });
    },
  );

  ctx.app.put(
    "/api/subscriptions/proration/settings",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        policy?: unknown;
      };
      if (!isProrationPolicy(body.policy)) {
        return c.json(
          { error: "changes take effect next period, or immediately" },
          400,
        );
      }
      const values = { organizationId: orgId, prorationPolicy: body.policy };
      const [row] = await db
        .insert(subscriptionSettings)
        .values(values)
        .onConflictDoUpdate({
          target: subscriptionSettings.organizationId,
          set: values,
        })
        .returning();
      return c.json({ policy: row?.prorationPolicy ?? PRORATION_DEFAULT });
    },
  );
}
