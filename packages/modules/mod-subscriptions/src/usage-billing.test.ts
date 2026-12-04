import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { and, asc, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { runSubscriptionBilling } from "./billing";
import { nextInvoiceFor, tonightsRun } from "./next-invoice";
import { meters, planUsage, readings, usagePeriods } from "./schema";
import { settleUsageOnItsOwnClock } from "./usage-settlement";

/**
 * A subscription that bills for what somebody used, end to end.
 *
 * The arithmetic has its own tests and so does the window; this is the part
 * those two cannot prove — that a period's readings reach an invoice, once, with
 * the recurring charge beside them, in the books, and that the period after it
 * starts where the last one ended.
 *
 * Every run passes `organizationId`: this database is shared, and a run without
 * it bills profiles another suite created and then fails on what that suite did
 * to its own ledger.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `usage-${suffix}`;
let contactId: string;
let planId: string;
let meterId: string;
let chargeId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Metered ${suffix}`,
    slug: `usage-${suffix}`,
    createdAt: new Date(),
  });
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "A hosting customer",
      kind: "customer",
    })
    .returning();
  if (!contact) throw new Error("no contact");
  contactId = contact.id;

  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Hosting ${suffix}`,
      unitPriceCents: 2_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  if (!plan) throw new Error("no plan");
  planId = plan.id;

  const [meter] = await db
    .insert(meters)
    .values({
      organizationId: orgId,
      code: "api-calls",
      label: "API calls",
      unit: "call",
    })
    .returning();
  if (!meter) throw new Error("no meter");
  meterId = meter.id;

  /*
   * 1,000 free, then 5c each. The arrangement a hosting plan actually sells, and
   * written the way the model means it: blocks of one, and the first tier covers
   * a thousand of them.
   */
  const [charge] = await db
    .insert(planUsage)
    .values({
      organizationId: orgId,
      planItemId: planId,
      name: "API calls",
      measure: "total",
      pricing: "each_tier",
      tiers: [
        { blocks: [{ meterId, blockSize: 1, blocks: 1_000, blockCents: 0 }] },
        { blocks: [{ meterId, blockSize: 1, blocks: null, blockCents: 5 }] },
      ],
    })
    .returning();
  if (!charge) throw new Error("no charge");
  chargeId = charge.id;
});

afterAll(async () => {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  if (entries.length) {
    await db.delete(schema.journalLines).where(
      inArray(
        schema.journalLines.entryId,
        entries.map((e) => e.id),
      ),
    );
  }
  const invoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  if (invoices.length) {
    await db.delete(schema.invoiceLines).where(
      inArray(
        schema.invoiceLines.invoiceId,
        invoices.map((i) => i.id),
      ),
    );
  }
  for (const [table, column] of [
    [readings, readings.organizationId],
    [usagePeriods, usagePeriods.organizationId],
    [planUsage, planUsage.organizationId],
    [meters, meters.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
    [schema.exchangeRates, schema.exchangeRates.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

/** Only this test's subscription is live, so `issued` counts its work alone. */
afterEach(async () => {
  await db
    .update(schema.recurringProfiles)
    .set({ active: false })
    .where(eq(schema.recurringProfiles.organizationId, orgId));
});

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

async function subscribe(overrides: Record<string, unknown> = {}) {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId,
      planItemId: planId,
      name: `Hosting ${suffix}`,
      quantity: 1,
      unitPriceCents: 2_000,
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: day("2026-03-01"),
      startedAt: day("2026-02-01"),
      billedThroughAt: day("2026-03-01"),
      status: "active",
      ...overrides,
    })
    .returning();
  if (!profile) throw new Error("no profile");
  return profile;
}

async function record(
  profileId: string,
  quantity: number,
  at: string,
  reference: string,
) {
  await db.insert(readings).values({
    organizationId: orgId,
    profileId,
    meterId,
    quantity,
    at: new Date(at),
    // Unique per subscription as well as per batch: the constraint is per
    // business, and two tests in one business using "feb" is the constraint
    // doing its job rather than a clash worth loosening it for.
    reference: `${reference}-${profileId.slice(0, 8)}`,
  });
}

async function invoicesFor(profileId: string) {
  const periods = await db
    .select({ invoiceId: schema.recurringPeriods.invoiceId })
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, profileId));
  const ids = periods
    .map((p) => p.invoiceId)
    .filter((id): id is string => id !== null);
  if (ids.length === 0) return [];
  return db
    .select()
    .from(schema.invoices)
    .where(inArray(schema.invoices.id, ids))
    .orderBy(asc(schema.invoices.createdAt));
}

/**
 * The whole feature in one test: a month's readings reach the invoice beside the
 * recurring charge, priced through the tiers.
 *
 * 1,400 calls on a plan giving the first 1,000 away and charging 5c after: £20
 * for the month plus £20 of calls. A single figure, worked out by hand, and
 * wrong in both directions if the tiers or the window are wrong.
 */
test("a month's usage is billed with the month's subscription", async () => {
  const profile = await subscribe();
  await record(profile.id, 900, "2026-02-10T09:00:00Z", "feb-10");
  await record(profile.id, 500, "2026-02-20T09:00:00Z", "feb-20");

  const run = await runSubscriptionBilling(day("2026-03-01"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(1);

  const [invoice] = await invoicesFor(profile.id);
  // 2,000 for the month + 400 chargeable calls at 5c = 2,000 + 2,000.
  expect(invoice?.totalCents).toBe(4_000);

  const lines = await db
    .select({
      description: schema.invoiceLines.description,
      unitPriceCents: schema.invoiceLines.unitPriceCents,
    })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id ?? ""));
  expect(lines).toHaveLength(2);
  const usageLine = lines.find((l) => l.description.includes("API calls"));
  expect(usageLine?.unitPriceCents).toBe(2_000);
  /*
   * The count a customer reads, grouped. Not the tier count: a charge may price
   * several meters now — "1,010 minutes, 1,100 megabytes" — and "across 2 tiers"
   * beside that says nothing about which meter crossed them. The tier-by-tier
   * working is on the period row for anybody who asks.
   */
  expect(usageLine?.description).toBe("API calls — 1,400 calls");

  // The working is kept, because "why is this £20" is asked a year later.
  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charge?.quantities).toEqual({ [meterId]: 1_400 });
  expect(charge?.amountCents).toBe(2_000);
  expect(charge?.workings).toHaveLength(2);
  expect(charge?.invoiceId).toBe(invoice?.id ?? null);
  // And it is in the books with everything else: the ledger is the truth.
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  expect(entries.length).toBeGreaterThan(0);
});

/**
 * The second month starts where the first ended.
 *
 * The failure this is written against is silent in both directions: a window
 * derived by stepping back a month overlaps or gaps around any boundary that has
 * clamped, so February's calls are either billed twice or given away, and the
 * invoice adds up either way.
 */
test("the next period bills only what came after the last one", async () => {
  const profile = await subscribe();
  await record(profile.id, 1_200, "2026-02-15T09:00:00Z", "feb");
  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  // March's traffic, and February's is already paid for.
  await db
    .update(schema.recurringProfiles)
    .set({ active: true })
    .where(eq(schema.recurringProfiles.id, profile.id));
  await record(profile.id, 1_100, "2026-03-10T09:00:00Z", "mar");

  await runSubscriptionBilling(day("2026-04-01"), { organizationId: orgId });

  const charges = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id))
    .orderBy(asc(usagePeriods.periodStart));
  expect(charges).toHaveLength(2);
  expect(charges[0]?.quantities).toEqual({ [meterId]: 1_200 });
  expect(charges[1]?.quantities).toEqual({ [meterId]: 1_100 });
  // Each month's free thousand, not one between them.
  expect(charges[0]?.amountCents).toBe(1_000);
  expect(charges[1]?.amountCents).toBe(500);
  // Touching, not overlapping: no reading can be in both.
  expect(charges[1]?.periodStart).toEqual(charges[0]?.periodEnd as Date);
});

/**
 * A second run at the same boundary bills nothing more.
 *
 * An operator re-running one customer, a retried job, two workers. The window is
 * empty once the charge exists, and the unique constraint is the other half for
 * the attempt that failed partway.
 */
test("running the same boundary twice does not bill the usage twice", async () => {
  const profile = await subscribe();
  await record(profile.id, 2_000, "2026-02-11T09:00:00Z", "feb");

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });
  await db
    .update(schema.recurringProfiles)
    .set({ active: true, nextRunAt: day("2026-03-01") })
    .where(eq(schema.recurringProfiles.id, profile.id));
  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const charges = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charges).toHaveLength(1);
});

/**
 * A trial's usage is free, and the first invoice is raised the day it ends.
 *
 * Without the clamp, "free for a month" arrives with a bill for every call made
 * during it — which is the complaint, correctly made.
 */
test("usage during a trial is not billed", async () => {
  const profile = await subscribe({
    nextRunAt: day("2026-03-01"),
    trialEndsAt: day("2026-03-01"),
    status: "trialing",
    startedAt: null,
    billedThroughAt: null,
  });
  await record(profile.id, 5_000, "2026-02-14T09:00:00Z", "trial");

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const charges = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charges).toHaveLength(0);

  const [invoice] = await invoicesFor(profile.id);
  // The month ahead, and nothing else.
  expect(invoice?.totalCents).toBe(2_000);
});

/**
 * A subscription that ends is billed for the period it has just finished.
 *
 * Nothing else ever would: the run stops the profile, no later invoice exists,
 * and the month's traffic is given away — every time, for every leaving
 * customer, quietly.
 */
test("a leaving customer is billed for what they used on the way out", async () => {
  const profile = await subscribe({
    cancelAt: day("2026-03-01"),
    nextRunAt: day("2026-03-01"),
  });
  await record(profile.id, 3_000, "2026-02-18T09:00:00Z", "last");

  const run = await runSubscriptionBilling(day("2026-03-01"), {
    organizationId: orgId,
  });
  expect(run.ended).toBe(1);
  expect(run.issued).toBe(1);

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  // 2,000 chargeable calls at 5c, and no recurring line for a month nobody has.
  expect(charge?.amountCents).toBe(10_000);

  const invoice = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, charge?.invoiceId ?? ""));
  expect(invoice[0]?.totalCents).toBe(10_000);

  const [stopped] = await db
    .select({ active: schema.recurringProfiles.active })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(stopped?.active).toBe(false);
});

/**
 * A plan with no monthly fee still bills its usage.
 *
 * Pay-for-what-you-use is a plan priced at nought with a meter on it. The
 * recurring side raises nothing and claims no period, so anything keyed on the
 * recurring claim would never bill the usage at all — which is the whole reason
 * the usage window is remembered rather than derived from one.
 */
test("a plan costing nothing a month still bills what was used", async () => {
  const profile = await subscribe({ unitPriceCents: 0 });
  await record(profile.id, 1_500, "2026-02-12T09:00:00Z", "pay-as-you-go");

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  // 500 chargeable calls at 5c.
  expect(charge?.amountCents).toBe(2_500);

  // And the invoice has the usage line and nothing else: there is no monthly
  // charge to put on it.
  const [invoice] = await invoicesFor(profile.id);
  expect(invoice?.totalCents).toBe(2_500);
  const lines = await db
    .select({ description: schema.invoiceLines.description })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id ?? ""));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.description).toContain("API calls");
});

/** The preview says what is on the clock, not what is final. */
test("the preview carries the usage so far and names the meter", async () => {
  const profile = await subscribe();
  await record(profile.id, 1_600, "2026-02-14T09:00:00Z", "so-far");

  const next = await nextInvoiceFor(orgId, profile, day("2026-02-20"));
  expect(next.outcome).toBe("bill");
  expect(next.usage).toHaveLength(1);
  expect(next.usage[0]?.meter).toBe("API calls");
  expect(next.usage[0]?.quantities[0]?.quantity).toBe(1_600);
  // 600 chargeable calls at 5c, on top of the 2,000 for the month.
  expect(next.usage[0]?.amountCents).toBe(3_000);
  expect(next.money?.totalCents).toBe(5_000);
});

/**
 * A catch-up's preview counts each period's readings once.
 *
 * Nothing is claimed until the run, so a preview asking each period afresh read
 * February's calls into March's invoice as well. Each invoice it lists has to be
 * the invoice that arrives.
 */
test("a lapsed metered subscription previews each period's own usage", async () => {
  const profile = await subscribe();
  await record(profile.id, 1_200, "2026-02-15T09:00:00Z", "lapse-feb");
  await record(profile.id, 1_100, "2026-03-10T09:00:00Z", "lapse-mar");
  const now = new Date("2026-04-01T23:59:59Z");

  const row = (await tonightsRun(orgId, now)).find(
    (r) => r.profileId === profile.id,
  );
  // 2,000 a month, plus 200 and then 100 chargeable calls at 5c.
  expect(row?.invoices.map((i) => i.money.totalCents)).toEqual([3_000, 2_500]);

  await runSubscriptionBilling(now, { organizationId: orgId });
  const raised = await invoicesFor(profile.id);
  expect(raised.map((i) => i.totalCents)).toEqual([3_000, 2_500]);
});

/** A subscription on a plan with no meters is unchanged by any of this. */
test("a plan with no meters bills exactly as it did", async () => {
  const [plain] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Plain ${suffix}`,
      unitPriceCents: 1_500,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  const profile = await subscribe({ planItemId: plain?.id });
  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [invoice] = await invoicesFor(profile.id);
  expect(invoice?.totalCents).toBe(2_000);
  const lines = await db
    .select({ id: schema.invoiceLines.id })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id ?? ""));
  expect(lines).toHaveLength(1);

  await db
    .delete(schema.billableItems)
    .where(
      and(
        eq(schema.billableItems.id, plain?.id ?? ""),
        eq(schema.billableItems.organizationId, orgId),
      ),
    );
});

// ---------------------------------------------------------------------------
// A minimum charge, a monthly settlement, and a balance that can be read
// ---------------------------------------------------------------------------

/** A meter priced by whatever recorded it, with a floor and an allowance. */
async function resoldMeter(over: Record<string, unknown> = {}) {
  const [meter] = await db
    .insert(meters)
    .values({
      organizationId: orgId,
      code: `lookups-${crypto.randomUUID().slice(0, 8)}`,
      label: "Lookups",
      unit: "lookup",
    })
    .returning();
  if (!meter) throw new Error("no meter");
  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Resold ${crypto.randomUUID().slice(0, 6)}`,
      unitPriceCents: 1_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  if (!plan) throw new Error("no plan");
  await db.insert(planUsage).values({
    organizationId: orgId,
    planItemId: plan.id,
    name: "Lookups",
    measure: "cost",
    // A cost charge has no tiers, so the meters it prices are named here instead
    // — the same place every other charge names them.
    tiers: [
      {
        blocks: [
          { meterId: meter.id, blockSize: 1, blocks: null, blockCents: 0 },
        ],
      },
    ],
    minimumCents: 500,
    carryPeriods: 3,
    ...over,
  });
  return { meter, plan };
}

/**
 * The price is not ours to work out, so each reading brings its own.
 *
 * A resold service has forty endpoints at forty prices, which is not a tier
 * table and never becomes one. The period is the sum, in millionths, because a
 * call can cost a fraction of a penny and a thousand of them have to add up to
 * what was actually spent.
 */
test("a cost meter bills the sum of what its readings cost", async () => {
  const { meter, plan } = await resoldMeter({ minimumCents: 0 });
  const profile = await subscribe({ planItemId: plan.id });
  for (const [i, micros] of [8_400_000, 2_100_000, 36_000].entries()) {
    await db.insert(readings).values({
      organizationId: orgId,
      profileId: profile.id,
      meterId: meter.id,
      quantity: 1,
      amountMicros: micros,
      at: new Date(`2026-02-${10 + i}T09:00:00Z`),
      reference: `cost-${i}-${profile.id.slice(0, 8)}`,
    });
  }

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  // 10,536,000 millionths = 1,053 whole cents, and 6,000 left over.
  expect(charge?.amountCents).toBe(1_053);
  expect(charge?.remainderMicros).toBe(6_000);
});

/**
 * Under the floor, nothing is invoiced and the amount waits.
 *
 * Card fees on a forty-cent charge cost more than the charge collects. Nothing
 * is claimed, so the readings are still in the next window — which is
 * carry-forward with no second ledger to keep in step.
 */
test("a period under the minimum carries instead of being invoiced", async () => {
  // Fifty cents, so that two forty-cent months clear it and one does not. The
  // fixture's own default is five pounds, which neither month would reach.
  const { meter, plan } = await resoldMeter({ minimumCents: 50 });
  const profile = await subscribe({ planItemId: plan.id });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 400_000, // forty cents
    at: new Date("2026-02-11T09:00:00Z"),
    reference: `small-${profile.id.slice(0, 8)}`,
  });

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  // Nothing claimed and nothing billed — the subscription's own line only.
  expect(
    await db
      .select({ id: usagePeriods.id })
      .from(usagePeriods)
      .where(eq(usagePeriods.profileId, profile.id)),
  ).toHaveLength(0);
  const [invoice] = await invoicesFor(profile.id);
  expect(invoice?.totalCents).toBe(2_000);

  // Next month it is still there, and with more beside it it clears the floor.
  await db
    .update(schema.recurringProfiles)
    .set({ active: true })
    .where(eq(schema.recurringProfiles.id, profile.id));
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 400_000,
    at: new Date("2026-03-11T09:00:00Z"),
    reference: `small-2-${profile.id.slice(0, 8)}`,
  });
  await runSubscriptionBilling(day("2026-04-01"), { organizationId: orgId });

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  // Both months together: eighty cents, which is over the fifty-cent floor.
  expect(charge?.amountCents).toBe(80);
  // And the window it claims covers both, which is what stops it being billed
  // again.
  expect(charge?.periodStart).toEqual(day("2026-02-01"));
  expect(charge?.periodEnd).toEqual(day("2026-04-01"));
});

/**
 * Carried as long as the plan allows, it bills whatever it comes to.
 *
 * Carrying indefinitely is how a small kindness becomes an audit finding.
 */
test("a carry that has run out of patience bills under the minimum", async () => {
  const { meter, plan } = await resoldMeter({ carryPeriods: 1 });
  const profile = await subscribe({
    planItemId: plan.id,
    startedAt: day("2026-01-01"),
  });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 200_000, // twenty cents, under the fifty-cent floor
    at: new Date("2026-01-15T09:00:00Z"),
    reference: `patient-${profile.id.slice(0, 8)}`,
  });

  // Two months later: one period carried is all this plan allows.
  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charge?.amountCents).toBe(20);
});

/**
 * An annual subscription settles its usage monthly.
 *
 * Settling with the subscription means a year of somebody else's costs carried
 * as exposure, and then one alarming invoice instead of twelve ordinary ones.
 */
test("a yearly subscription's monthly meter settles on its own clock", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "monthly",
    minimumCents: 0,
  });
  const profile = await subscribe({
    planItemId: plan.id,
    interval: "yearly",
    nextRunAt: day("2027-01-01"),
    startedAt: day("2026-01-01"),
    billedThroughAt: day("2027-01-01"),
  });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 4,
    amountMicros: 9_000_000,
    at: new Date("2026-02-14T09:00:00Z"),
    reference: `annual-${profile.id.slice(0, 8)}`,
  });

  // The billing run has nothing to do — the subscription is not due until 2027.
  const billed = await runSubscriptionBilling(day("2026-03-02"), {
    organizationId: orgId,
  });
  expect(billed.issued).toBe(0);

  // The sweep settles February on its own.
  const settled = await settleUsageOnItsOwnClock(
    new Date("2026-03-02T03:00:00Z"),
    {
      organizationId: orgId,
    },
  );
  expect(settled.issued).toBe(1);

  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charge?.amountCents).toBe(900);
  // A usage-only invoice: there is no subscription charge to put beside it.
  const invoice = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, charge?.invoiceId ?? ""));
  expect(invoice[0]?.totalCents).toBe(900);

  // And running it again that month settles nothing further.
  const again = await settleUsageOnItsOwnClock(
    new Date("2026-03-03T03:00:00Z"),
    {
      organizationId: orgId,
    },
  );
  expect(again.issued).toBe(0);
});

/**
 * A quarterly meter settles when its quarter closes, not on the first night
 * there is something on it.
 */
test("a quarterly meter on a yearly subscription settles by the quarter", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "quarterly",
    minimumCents: 0,
  });
  const profile = await subscribe({
    planItemId: plan.id,
    interval: "yearly",
    nextRunAt: day("2027-01-01"),
    startedAt: day("2026-01-01"),
    billedThroughAt: day("2027-01-01"),
  });
  for (const [at, micros, ref] of [
    ["2026-02-14T09:00:00Z", 9_000_000, "feb"],
    ["2026-03-20T09:00:00Z", 5_000_000, "mar"],
  ] as const) {
    await db.insert(readings).values({
      organizationId: orgId,
      profileId: profile.id,
      meterId: meter.id,
      quantity: 1,
      amountMicros: micros,
      at: new Date(at),
      reference: `quarter-${ref}-${profile.id.slice(0, 8)}`,
    });
  }

  // Early March: the quarter is still open.
  const early = await settleUsageOnItsOwnClock(
    new Date("2026-03-02T03:00:00Z"),
    { organizationId: orgId },
  );
  expect(early.issued).toBe(0);

  // Early April: the quarter has closed, and both readings are on it.
  const closed = await settleUsageOnItsOwnClock(
    new Date("2026-04-02T03:00:00Z"),
    { organizationId: orgId },
  );
  expect(closed.issued).toBe(1);
  const [charge] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charge?.amountCents).toBe(1_400);
});

/**
 * A renewal and a monthly meter on the same day: one invoice, not two.
 *
 * The renewal at 02:00 used to leave the meter to the 03:00 sweep, so a monthly
 * subscriber with a monthly meter woke to two invoices from the same business
 * every first of the month. The renewal now carries the month just ended, and
 * the sweep finds nothing left to claim — however many times either runs.
 */
test("a renewal on the meter's own day carries its usage on one invoice", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "monthly",
    minimumCents: 0,
  });
  const profile = await subscribe({ planItemId: plan.id });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 5_000_000,
    at: new Date("2026-02-14T09:00:00Z"),
    reference: `same-day-${profile.id.slice(0, 8)}`,
  });

  const night = day("2026-03-01");
  const morning = new Date("2026-03-01T03:00:00Z");
  expect(
    (await runSubscriptionBilling(night, { organizationId: orgId })).issued,
  ).toBe(1);
  expect(
    (await settleUsageOnItsOwnClock(morning, { organizationId: orgId })).issued,
  ).toBe(0);

  // The night run twice over, and the sweep again the next day: nothing more.
  expect(
    (await runSubscriptionBilling(night, { organizationId: orgId })).issued,
  ).toBe(0);
  expect(
    (
      await settleUsageOnItsOwnClock(new Date("2026-03-02T03:00:00Z"), {
        organizationId: orgId,
      })
    ).issued,
  ).toBe(0);

  const [invoice, ...more] = await invoicesFor(profile.id);
  expect(more).toHaveLength(0);
  expect(invoice?.totalCents).toBe(2_500);
  const usageInvoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.contactId, contactId),
        eq(schema.invoices.totalCents, 500),
      ),
    );
  expect(usageInvoices).toHaveLength(0);

  // Settled once, on that invoice.
  const settled = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(settled).toHaveLength(1);
  expect(settled[0]?.invoiceId).toBe(invoice?.id ?? "");
});

/** On any other day the meter keeps its own clock, and the renewal its own. */
test("a renewal mid-month leaves a monthly meter to its own clock", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "monthly",
    minimumCents: 0,
  });
  const profile = await subscribe({
    planItemId: plan.id,
    nextRunAt: day("2026-03-15"),
    startedAt: day("2026-02-15"),
    billedThroughAt: day("2026-03-15"),
  });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 5_000_000,
    at: new Date("2026-02-20T09:00:00Z"),
    reference: `mid-month-${profile.id.slice(0, 8)}`,
  });

  // The 1st: the sweep settles February on its own invoice.
  const settled = await settleUsageOnItsOwnClock(
    new Date("2026-03-02T03:00:00Z"),
    { organizationId: orgId },
  );
  expect(settled.issued).toBe(1);

  // The 15th: the renewal is the subscription alone.
  await runSubscriptionBilling(day("2026-03-15"), { organizationId: orgId });
  const [invoice] = await invoicesFor(profile.id);
  expect(invoice?.totalCents).toBe(2_000);
  expect(
    await db
      .select({ id: usagePeriods.id })
      .from(usagePeriods)
      .where(eq(usagePeriods.profileId, profile.id)),
  ).toHaveLength(1);
});

/**
 * And the preview of a renewal says what the renewal will carry.
 *
 * A monthly meter whose boundary is the renewal day is part of the renewal's
 * figure. One whose boundary comes first is shown, but settles on its own
 * invoice, so it is not.
 */
test("a renewal's preview counts a meter on its own clock only on the same day", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "monthly",
    minimumCents: 0,
  });
  const onTheFirst = await subscribe({ planItemId: plan.id });
  const onTheFifteenth = await subscribe({
    planItemId: plan.id,
    nextRunAt: day("2026-03-15"),
    billedThroughAt: day("2026-03-15"),
  });
  for (const profile of [onTheFirst, onTheFifteenth]) {
    await db.insert(readings).values({
      organizationId: orgId,
      profileId: profile.id,
      meterId: meter.id,
      quantity: 1,
      amountMicros: 5_000_000,
      at: new Date("2026-02-14T09:00:00Z"),
      reference: `preview-own-${profile.id.slice(0, 8)}`,
    });
  }

  const same = await nextInvoiceFor(orgId, onTheFirst, day("2026-02-20"));
  expect(same.usage.map((u) => u.settles)).toEqual(["monthly"]);
  expect(same.money?.subtotalCents).toBe(2_500);

  const apart = await nextInvoiceFor(orgId, onTheFifteenth, day("2026-03-01"));
  expect(apart.usage.map((u) => u.settles)).toEqual(["monthly"]);
  expect(apart.money?.subtotalCents).toBe(2_000);
});

/** The allowance comes off first, and does not roll over. */
test("usage inside the allowance is not billed and does not accumulate", async () => {
  const { meter, plan } = await resoldMeter({
    includedMicros: 10_000_000,
    minimumCents: 0,
  });
  const profile = await subscribe({ planItemId: plan.id });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 1,
    amountMicros: 4_000_000,
    at: new Date("2026-02-14T09:00:00Z"),
    reference: `inside-${profile.id.slice(0, 8)}`,
  });

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });
  expect(
    await db
      .select({ id: usagePeriods.id })
      .from(usagePeriods)
      .where(eq(usagePeriods.profileId, profile.id)),
  ).toHaveLength(0);

  // The preview says so rather than showing a figure somebody will be charged.
  const next = await nextInvoiceFor(orgId, profile, day("2026-02-20"));
  const used = next.usage.find((u) => u.meter === "Lookups");
  expect(used?.billing).toBe(false);
  expect(used?.says).toContain("includes");
});

// ---------------------------------------------------------------------------
// A charge that prices several meters, and one that measures a peak
// ---------------------------------------------------------------------------

/** A second meter, for the charges that price more than one thing. */
async function anotherMeter(code: string, label: string, unit: string) {
  const [meter] = await db
    .insert(meters)
    .values({ organizationId: orgId, code, label, unit })
    .returning();
  if (!meter) throw new Error("no meter");
  return meter;
}

/**
 * One charge, two meters, one invoice line.
 *
 * The reference's own example: minutes in blocks of ten and data by the
 * megabyte, priced in one arrangement. Each meter goes through its own blocks and
 * the amounts add up to one line, which is the document shape as well as the
 * arithmetic.
 */
test("a charge pricing two meters bills them on one line", async () => {
  const minutes = await anotherMeter(
    `minutes-${crypto.randomUUID().slice(0, 8)}`,
    "Minutes",
    "minute",
  );
  const data = await anotherMeter(
    `data-${crypto.randomUUID().slice(0, 8)}`,
    "Data",
    "megabyte",
  );
  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Phone ${crypto.randomUUID().slice(0, 6)}`,
      unitPriceCents: 3_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  if (!plan) throw new Error("no plan");

  await db.insert(planUsage).values({
    organizationId: orgId,
    planItemId: plan.id,
    name: "Calls and data",
    measure: "total",
    pricing: "each_tier",
    tiers: [
      {
        blocks: [
          { meterId: minutes.id, blockSize: 10, blocks: 100, blockCents: 100 },
          { meterId: data.id, blockSize: 1, blocks: 1_024, blockCents: 50 },
        ],
      },
      {
        blocks: [
          { meterId: minutes.id, blockSize: 10, blocks: null, blockCents: 50 },
          { meterId: data.id, blockSize: 1, blocks: null, blockCents: 25 },
        ],
      },
    ],
  });

  const profile = await subscribe({ planItemId: plan.id });
  for (const [meter, quantity] of [
    [minutes, 1_010],
    [data, 1_100],
  ] as const) {
    await db.insert(readings).values({
      organizationId: orgId,
      profileId: profile.id,
      meterId: meter.id,
      quantity,
      at: new Date("2026-02-14T09:00:00Z"),
      reference: `bundle-${meter.id.slice(0, 8)}`,
    });
  }

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [invoice] = await invoicesFor(profile.id);
  const lines = await db
    .select({
      description: schema.invoiceLines.description,
      unitPriceCents: schema.invoiceLines.unitPriceCents,
    })
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id ?? ""));

  // The subscription and exactly one usage line, not one per meter.
  expect(lines).toHaveLength(2);
  const usage = lines.find((l) => l.description.startsWith("Calls and data"));
  /*
   * Minutes: 100 blocks of ten at £1, then one block at 50p — £100.50. Blocks,
   * not units: read as units the first tier would hold a hundred minutes and
   * nine hundred would spill into the cheaper tier.
   * Data: 1,024 at 50p, then 76 at 25p — £531.
   */
  expect(usage?.unitPriceCents).toBe(10_050 + 51_200 + 1_900);
  expect(usage?.description).toBe(
    "Calls and data — 1,010 minutes, 1,100 megabytes",
  );

  const [period] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(period?.quantities).toEqual({
    [minutes.id]: 1_010,
    [data.id]: 1_100,
  });
  // Four lines of working: two meters across two tiers each.
  expect(period?.workings).toHaveLength(4);
});

/**
 * A peak charge: the tier is reached only when every limit in it is satisfied.
 *
 * This is the arrangement that cannot be two charges. A business inside both
 * limits pays the tier's amount once; two charges would bill it twice.
 */
test("a peak charge bills one amount for the tier both limits allow", async () => {
  const seats = await anotherMeter(
    `seats-${crypto.randomUUID().slice(0, 8)}`,
    "Seats",
    "seat",
  );
  const bandwidth = await anotherMeter(
    `bandwidth-${crypto.randomUUID().slice(0, 8)}`,
    "Bandwidth",
    "megabit",
  );
  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Capacity ${crypto.randomUUID().slice(0, 6)}`,
      unitPriceCents: 0,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  if (!plan) throw new Error("no plan");

  await db.insert(planUsage).values({
    organizationId: orgId,
    planItemId: plan.id,
    name: "Capacity",
    measure: "peak",
    tiers: [
      {
        limits: [
          { meterId: seats.id, max: 500 },
          { meterId: bandwidth.id, max: 100 },
        ],
        blockCents: 500,
      },
      {
        limits: [
          { meterId: seats.id, max: null },
          { meterId: bandwidth.id, max: null },
        ],
        blockCents: 10_000,
      },
    ],
  });

  const profile = await subscribe({ planItemId: plan.id, unitPriceCents: 0 });
  // Inside both all month: the cheap tier, once.
  for (const [meter, readingsTaken] of [
    [seats, [200, 480, 300]],
    [bandwidth, [40, 90, 60]],
  ] as const) {
    for (const [i, quantity] of readingsTaken.entries()) {
      await db.insert(readings).values({
        organizationId: orgId,
        profileId: profile.id,
        meterId: meter.id,
        quantity,
        at: new Date(`2026-02-1${i}T09:00:00Z`),
        reference: `peak-${meter.id.slice(0, 8)}-${i}`,
      });
    }
  }

  await runSubscriptionBilling(day("2026-03-01"), { organizationId: orgId });

  const [period] = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  // Five pounds, not ten: one tier, both limits satisfied.
  expect(period?.amountCents).toBe(500);
  // The peak of each, not the sum and not the last.
  expect(period?.quantities).toEqual({
    [seats.id]: 480,
    [bandwidth.id]: 90,
  });

  // And the plan has no monthly fee, so the invoice is the capacity alone.
  const invoice = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, period?.invoiceId ?? ""));
  expect(invoice[0]?.totalCents).toBe(500);
});

/**
 * Ten nights' runs and ten sweeps at the same moment bill one renewal and one
 * usage window.
 *
 * Two workers, a retried job and an operator re-running a customer all land
 * here together. The schedule cannot answer it — every one of them read the
 * same `nextRunAt` before any had written — so the claim rows do.
 */
test("ten billing runs and ten sweeps at once bill the renewal and its usage once", async () => {
  const profile = await subscribe();
  await record(profile.id, 2_000, "2026-02-11T09:00:00Z", "race");

  const night = day("2026-03-01");
  const runs = await Promise.all([
    ...Array.from({ length: 10 }, () =>
      runSubscriptionBilling(night, { organizationId: orgId }),
    ),
    ...Array.from({ length: 10 }, () =>
      settleUsageOnItsOwnClock(new Date("2026-03-01T03:00:00Z"), {
        organizationId: orgId,
      }),
    ),
  ]);
  expect(runs.reduce((n, r) => n + r.issued, 0)).toBe(1);
  expect(await invoicesFor(profile.id)).toHaveLength(1);
  const charges = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charges).toHaveLength(1);
}, 30_000);

test("ten sweeps at once settle a meter on its own clock once", async () => {
  const { meter, plan } = await resoldMeter({
    billEvery: "monthly",
    minimumCents: 0,
  });
  const profile = await subscribe({
    planItemId: plan.id,
    interval: "yearly",
    nextRunAt: day("2027-01-01"),
    startedAt: day("2026-01-01"),
    billedThroughAt: day("2027-01-01"),
  });
  await db.insert(readings).values({
    organizationId: orgId,
    profileId: profile.id,
    meterId: meter.id,
    quantity: 4,
    amountMicros: 9_000_000,
    at: new Date("2026-02-14T09:00:00Z"),
    reference: `race-own-${profile.id.slice(0, 8)}`,
  });

  const runs = await Promise.all(
    Array.from({ length: 10 }, () =>
      settleUsageOnItsOwnClock(new Date("2026-03-02T03:00:00Z"), {
        organizationId: orgId,
      }),
    ),
  );
  expect(runs.reduce((n, r) => n + r.issued, 0)).toBe(1);
  const charges = await db
    .select()
    .from(usagePeriods)
    .where(eq(usagePeriods.profileId, profile.id));
  expect(charges).toHaveLength(1);
  const usageInvoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, charges[0]?.invoiceId ?? ""));
  expect(usageInvoices).toHaveLength(1);
}, 30_000);
