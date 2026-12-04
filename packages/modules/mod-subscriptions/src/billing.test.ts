import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { defaultDueDate } from "@sentrello/db/documents";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import {
  CATCH_UP_LIMIT,
  billingRaceWindowForTest,
  periodNote,
  runSubscriptionBilling,
} from "./billing";
import { runDiscounts } from "./discounts";
import subscriptions from "./index";
import { tonightsRun } from "./next-invoice";
import { subscriptionDiscounts } from "./schema";

/**
 * The run that raises a subscription's invoices, proven on the money.
 *
 * There was none until 27 September. The module wrote `recurringProfiles`
 * rows and left the raising to Invoicing's recurring engine, which is Pro —
 * so a Free instance could buy Subscriptions for $30 a month and get five
 * screens, a dunning round and a charging sweep over invoices that never
 * existed. Nothing said so. These tests are the statement that it bills.
 *
 * Every one of them passes `organizationId`, because this database is
 * shared: a run without it picks up profiles another suite created and then
 * succeeds or fails on whatever that suite has done to *its* ledger.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `subbill-${suffix}`;
let contactId: string;
let planId: string;

/** Quebec's QST: 9.975%, which has no whole number of basis points. */
const QST_PPM = 99_750;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Subscription billing ${suffix}`,
    slug: `subbill-${suffix}`,
    createdAt: new Date(),
  });
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Wash Club Member",
      kind: "customer",
    })
    .returning();
  if (!contact) throw new Error("could not create the test contact");
  contactId = contact.id;

  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Monthly round ${suffix}`,
      unitPriceCents: 5_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
      billingIntervalCount: 1,
    })
    .returning();
  if (!plan) throw new Error("could not create the plan");
  planId = plan.id;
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
    [subscriptionDiscounts, subscriptionDiscounts.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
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

/**
 * Every test starts with only its own subscription live.
 *
 * The run bills every profile that is due, which is the point of it — so a
 * subscription left active by the test before this one is billed by this
 * one, and `issued` counts somebody else's work. Retiring them is cheaper
 * than an organization per test and keeps the counts exact, which is what
 * the assertions here are actually about.
 */
afterEach(async () => {
  await db
    .update(schema.recurringProfiles)
    .set({ active: false })
    .where(eq(schema.recurringProfiles.organizationId, orgId));
});

/** Somebody subscribed, due on 1 March unless the test says otherwise. */
async function subscribe(overrides: Record<string, unknown> = {}) {
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId,
      planItemId: planId,
      name: `Monthly round ${suffix}`,
      quantity: 1,
      unitPriceCents: 5_000,
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date("2026-03-01"),
      status: "active",
      ...overrides,
    })
    .returning();
  if (!profile) throw new Error("could not create the subscription");
  return profile;
}

const profileNow = async (id: string) => {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, id));
  return row;
};

/** The invoice a period claim points at — never "the newest one". */
async function invoiceFor(profileId: string, periodStart: Date) {
  const [period] = await db
    .select()
    .from(schema.recurringPeriods)
    .where(
      and(
        eq(schema.recurringPeriods.profileId, profileId),
        eq(schema.recurringPeriods.periodStart, periodStart),
      ),
    );
  if (!period?.invoiceId) return null;
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, period.invoiceId));
  return invoice ?? null;
}

async function entryFor(invoiceId: string) {
  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.source, `invoice:${invoiceId}`));
  return {
    debits: lines.reduce((s, l) => s + l.debitCents, 0),
    credits: lines.reduce((s, l) => s + l.creditCents, 0),
  };
}

/**
 * The period on the invoice, which both ends of are days rather than moments.
 *
 * `periodStart` is the profile's `nextRunAt` and `to` is that same arithmetic
 * one period on, and every writer of `nextRunAt` puts midnight UTC there. So
 * the label reads the stored UTC fields and no zone comes into it.
 *
 * Asserted with the machine's clock moved, because that is the only way to see
 * the fault: `bun test` runs in UTC here and in CI, so `toDateString()` — which
 * takes no zone and answers with wherever the machine is — was right on both
 * and a day out on every host in the first market we sell to. A subscription
 * billed on 1 March said "Sat Feb 28 to Tue Mar 31" on the customer's invoice.
 *
 * Restored by assignment rather than `delete`: deleting TZ leaves Bun unable to
 * honour the next change at all.
 */
test("the period on an invoice names the days, not the machine's", () => {
  const from = new Date("2026-03-01T00:00:00Z");
  const to = new Date("2026-04-01T00:00:00Z");
  const was =
    process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "America/Denver";
  try {
    expect(periodNote("Monthly round", from, to)).toBe(
      "Monthly round — Mar 1, 2026 to Apr 1, 2026",
    );
    // What the machine would have said, so the difference is visible.
    expect(new Date("2026-03-01T00:00:00Z").toDateString()).toBe(
      "Sat Feb 28 2026",
    );
  } finally {
    process.env.TZ = was;
  }
});

// ---------------------------------------------------------------------------
// It bills at all — the whole defect
// ---------------------------------------------------------------------------

test("a due subscription raises its invoice, in the books, with no Pro anywhere", async () => {
  const sub = await subscribe();

  const run = await runSubscriptionBilling(new Date("2026-03-02"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(1);
  expect(run.skipped).toEqual([]);

  const invoice = await invoiceFor(sub.id, new Date("2026-03-01"));
  expect(invoice?.totalCents).toBe(5_000);
  expect(invoice?.status).toBe("open");
  // Chaseable: overdue reminders filter on `dueDate is not null`.
  expect(invoice?.dueDate).toBeTruthy();

  const lines = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id as string));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.description).toBe(`Monthly round ${suffix}`);
  // And the period reaches the document the customer reads.
  expect(invoice?.notes).toBe(
    `Monthly round ${suffix} — Mar 1, 2026 to Apr 1, 2026`,
  );

  // Double-entry, balanced, or the revenue is on a document and nowhere else.
  const { debits, credits } = await entryFor(invoice?.id as string);
  expect(debits).toBe(5_000);
  expect(credits).toBe(5_000);

  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-04-01");
  expect(after?.billedThroughAt?.toISOString().slice(0, 10)).toBe("2026-04-01");
  expect(after?.generatedCount).toBe(1);
});

/**
 * The same period cannot be billed twice, whatever happens between runs.
 *
 * `nextRunAt` is a schedule and cannot answer this: a run that raised the
 * invoice and then died before writing it back still says the period is due.
 * `recurring_periods` answers it, because `UNIQUE (profile_id, period_start)`
 * means the second attempt loses in the database rather than in code.
 *
 * Simulated the way it actually goes wrong — the invoice exists and the
 * profile was never advanced — rather than by calling the run twice, which
 * the advanced `nextRunAt` would have stopped on its own and proved nothing.
 */
test("a period already billed is not billed again when the schedule says it is due", async () => {
  const sub = await subscribe({ nextRunAt: new Date("2026-06-01") });

  const first = await runSubscriptionBilling(new Date("2026-06-02"), {
    organizationId: orgId,
  });
  expect(first.issued).toBe(1);
  const invoice = await invoiceFor(sub.id, new Date("2026-06-01"));
  expect(invoice).toBeTruthy();

  // The crash: the invoice is out, the schedule never moved.
  await db
    .update(schema.recurringProfiles)
    .set({ nextRunAt: new Date("2026-06-01"), billedThroughAt: null })
    .where(eq(schema.recurringProfiles.id, sub.id));

  const second = await runSubscriptionBilling(new Date("2026-06-02"), {
    organizationId: orgId,
  });
  expect(second.issued).toBe(0);
  expect(
    second.skipped.some(
      (s) =>
        s.profileId === sub.id && s.reason === "this period is already billed",
    ),
  ).toBe(true);

  // One claim, one invoice, and the same one as before.
  const claims = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, sub.id));
  expect(claims).toHaveLength(1);
  expect(claims[0]?.invoiceId).toBe(invoice?.id as string);
});

/**
 * The claim and the invoice arrive together or not at all.
 *
 * Pro's engine claims the period in a transaction of its own and then takes
 * over an unfulfilled claim on the next run, which it has to: a claim it
 * refused would be a subscription that silently stopped billing. Here the
 * claim is written inside the invoice's own transaction, so there is no such
 * state to decide about — a period row exists if and only if its invoice
 * does, which is what the table's own documentation has always promised.
 */
test("a period that cannot be billed leaves no claim behind", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-11-01"),
    // A currency this business has never priced: refused, never guessed at.
    currency: "JPY",
  });

  const run = await runSubscriptionBilling(new Date("2026-11-02"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(0);
  expect(run.skipped.some((s) => s.profileId === sub.id)).toBe(true);

  const claims = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, sub.id));
  expect(claims).toHaveLength(0);

  // Left where it was, so it bills once somebody records a rate.
  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-11-01");
  expect(after?.generatedCount).toBe(0);
});

// ---------------------------------------------------------------------------
// What the module models, honoured by the run
// ---------------------------------------------------------------------------

test("five seats bill as five seats", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-04-01"),
    quantity: 5,
  });

  await runSubscriptionBilling(new Date("2026-04-02"), {
    organizationId: orgId,
  });

  const invoice = await invoiceFor(sub.id, new Date("2026-04-01"));
  expect(invoice?.totalCents).toBe(25_000);
  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id as string));
  expect(line?.quantity).toBe(5);
  expect(line?.unitPriceCents).toBe(5_000);
});

/**
 * Quebec's rate has no whole number of basis points.
 *
 * 9.975% as the nearest basis point, 998, is 9.98% — which bills $1,099.80
 * instead of $1,099.75. The line keeps both units: millionths as the truth,
 * the nearest basis point for anything still reading the old column.
 */
test("a Quebec subscription bills at exactly 9.975%", async () => {
  const [tax] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: "QST",
      rateBp: 998,
      ratePpm: QST_PPM,
      regime: "ca",
    })
    .returning();
  const sub = await subscribe({
    nextRunAt: new Date("2026-05-01"),
    unitPriceCents: 100_000,
    taxRatePpm: QST_PPM,
    taxRateBp: 998,
    taxDefinitionId: tax?.id,
  });

  await runSubscriptionBilling(new Date("2026-05-02"), {
    organizationId: orgId,
  });

  const invoice = await invoiceFor(sub.id, new Date("2026-05-01"));
  expect(invoice?.totalCents).toBe(109_975);
  expect(invoice?.taxCents).toBe(9_975);

  const [line] = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, invoice?.id as string));
  expect(line?.taxRatePpm).toBe(QST_PPM);
  expect(line?.taxRateBp).toBe(998);
  expect(line?.taxDefinitionId).toBe(tax?.id as string);

  const { debits, credits } = await entryFor(invoice?.id as string);
  expect(debits).toBe(109_975);
  expect(credits).toBe(109_975);
});

/**
 * The rate is the one frozen at signup, not the one the business charges now.
 *
 * A tax definition edited today must not silently reprice somebody who
 * agreed to a figure last year — the same rule as the price, for the same
 * reason.
 */
test("a rate change after signup does not reprice an existing subscriber", async () => {
  const [tax] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `GST ${suffix}`,
      rateBp: 500,
      ratePpm: 50_000,
      regime: "ca",
    })
    .returning();
  const sub = await subscribe({
    nextRunAt: new Date("2027-01-01"),
    unitPriceCents: 10_000,
    taxRatePpm: 50_000,
    taxRateBp: 500,
    taxDefinitionId: tax?.id,
  });

  // The business puts its rate up after they signed.
  await db
    .update(schema.taxDefinitions)
    .set({ rateBp: 1_500, ratePpm: 150_000 })
    .where(eq(schema.taxDefinitions.id, tax?.id as string));

  await runSubscriptionBilling(new Date("2027-01-02"), {
    organizationId: orgId,
  });

  const invoice = await invoiceFor(sub.id, new Date("2027-01-01"));
  // 5%, the rate on the subscription — not 15%, the rate in the catalogue.
  expect(invoice?.taxCents).toBe(500);
  expect(invoice?.totalCents).toBe(10_500);
});

/**
 * The price is the customer's, not the plan's.
 *
 * A business that raises its prices has not raised them for the people who
 * signed up last year, and a plan edited on a Tuesday must not rebill
 * everybody on Wednesday.
 */
test("a plan's new price does not reach an existing subscriber", async () => {
  const [plan] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Repriced plan ${suffix}`,
      unitPriceCents: 4_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
    })
    .returning();
  const sub = await subscribe({
    nextRunAt: new Date("2027-02-01"),
    planItemId: plan?.id,
    unitPriceCents: 4_000,
  });
  await db
    .update(schema.billableItems)
    .set({ unitPriceCents: 9_900 })
    .where(eq(schema.billableItems.id, plan?.id as string));

  await runSubscriptionBilling(new Date("2027-02-02"), {
    organizationId: orgId,
  });

  const invoice = await invoiceFor(sub.id, new Date("2027-02-01"));
  expect(invoice?.totalCents).toBe(4_000);
});

/**
 * Giving the product away is a subscription that costs nothing.
 *
 * What a comped subscriber must not get is a $0.00 invoice every month with
 * a journal entry of nothing behind it — and the profile must still move on,
 * or it is due for ever and skipped for ever.
 */
test("a subscription on a free plan bills nothing and moves on", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-07-01"),
    unitPriceCents: 0,
  });

  const run = await runSubscriptionBilling(new Date("2026-07-02"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(0);
  expect(run.skipped).toEqual([]);

  const claims = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, sub.id));
  expect(claims).toHaveLength(0);

  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-08-01");
  expect(after?.generatedCount).toBe(0);
  expect(after?.active).toBe(true);
});

test("a paused subscription bills nothing and keeps its date", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-08-01"),
    status: "paused",
  });

  const run = await runSubscriptionBilling(new Date("2026-08-02"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(0);

  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-08-01");
  expect(after?.generatedCount).toBe(0);
});

/**
 * A pause pressed while the run is part-way through is a pause.
 *
 * The run reads every due profile at the start and wrote the status it read
 * back with the advance, so a subscriber who paused in between was turned
 * back to active and billed for the month they had just stopped.
 */
test("a pause that lands mid-run is kept, and the period is not billed", async () => {
  const sub = await subscribe({ nextRunAt: new Date("2026-08-01") });

  billingRaceWindowForTest(async (profileId) => {
    if (profileId !== sub.id) return;
    await db
      .update(schema.recurringProfiles)
      .set({ status: "paused", active: false })
      .where(eq(schema.recurringProfiles.id, sub.id));
  });
  let run: Awaited<ReturnType<typeof runSubscriptionBilling>>;
  try {
    run = await runSubscriptionBilling(new Date("2026-08-02"), {
      organizationId: orgId,
    });
  } finally {
    billingRaceWindowForTest(null);
  }
  expect(run.issued).toBe(0);
  expect(run.skipped.map((s) => s.profileId)).toContain(sub.id);
  expect(await invoiceFor(sub.id, new Date("2026-08-01"))).toBeNull();

  const after = await profileNow(sub.id);
  expect(after?.status).toBe("paused");
  expect(after?.active).toBe(false);
  expect(after?.generatedCount).toBe(0);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-08-01");
});

/**
 * A cancellation taken back while the run is part-way through stays taken back.
 *
 * The run decided to stop the subscription on the row it read at the start,
 * and stopped it without asking again, so a customer who pressed "keep my
 * subscription" in that moment found it ended anyway.
 */
test("an uncancel that lands mid-run keeps the subscription going", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-10-01"),
    cancelAt: new Date("2026-10-01"),
    cancelledAt: new Date("2026-09-20"),
  });

  billingRaceWindowForTest(async (profileId) => {
    if (profileId !== sub.id) return;
    await db
      .update(schema.recurringProfiles)
      .set({ cancelAt: null, cancelledAt: null })
      .where(eq(schema.recurringProfiles.id, sub.id));
  });
  let run: Awaited<ReturnType<typeof runSubscriptionBilling>>;
  try {
    run = await runSubscriptionBilling(new Date("2026-10-02"), {
      organizationId: orgId,
    });
  } finally {
    billingRaceWindowForTest(null);
  }
  expect(run.ended).toBe(0);

  const after = await profileNow(sub.id);
  expect(after?.active).toBe(true);
  expect(after?.status).toBe("active");
  expect(after?.cancelAt).toBeNull();
});

test("a trial bills nothing until it ends, and then stops being a trial", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-09-10"),
    status: "trialing",
    trialEndsAt: new Date("2026-09-20"),
  });

  // Due, and still inside the trial: the only arrangement that tests the
  // guard rather than the scheduler.
  await runSubscriptionBilling(new Date("2026-09-15"), {
    organizationId: orgId,
  });
  const during = await profileNow(sub.id);
  expect(during?.generatedCount).toBe(0);
  expect(during?.status).toBe("trialing");

  await runSubscriptionBilling(new Date("2026-09-21"), {
    organizationId: orgId,
  });
  const billing = await profileNow(sub.id);
  expect(billing?.generatedCount).toBe(1);
  expect(billing?.status).toBe("active");
  expect(billing?.startedAt).toBeTruthy();
});

/**
 * Cancelling keeps the period already paid for.
 *
 * The customer bought this month; they keep it. What must not happen is one
 * more invoice for the month after — which is what a cancellation that only
 * set a flag would have allowed.
 */
test("a cancellation set for the period end bills no further", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2026-10-01"),
    cancelAt: new Date("2026-10-01"),
    cancelledAt: new Date("2026-09-20"),
  });

  const run = await runSubscriptionBilling(new Date("2026-10-02"), {
    organizationId: orgId,
  });
  expect(run.ended).toBeGreaterThanOrEqual(1);

  const after = await profileNow(sub.id);
  expect(after?.status).toBe("cancelled");
  expect(after?.active).toBe(false);
  expect(after?.generatedCount).toBe(0);
});

test("a subscription whose plan was deleted is skipped, not fatal", async () => {
  const [doomed] = await db
    .insert(schema.billableItems)
    .values({
      organizationId: orgId,
      name: `Withdrawn plan ${suffix}`,
      unitPriceCents: 5_000,
      unit: "subscription",
      kind: "service",
      billingInterval: "monthly",
    })
    .returning();
  const sub = await subscribe({
    nextRunAt: new Date("2027-03-01"),
    planItemId: doomed?.id,
  });
  // And somebody else due the same day, who must still be billed.
  const healthy = await subscribe({ nextRunAt: new Date("2027-03-01") });
  await db
    .delete(schema.billableItems)
    .where(eq(schema.billableItems.id, doomed?.id as string));

  const run = await runSubscriptionBilling(new Date("2027-03-02"), {
    organizationId: orgId,
  });
  expect(run.skipped.some((s) => s.profileId === sub.id)).toBe(true);
  expect(run.issued).toBe(1);
  expect(await invoiceFor(healthy.id, new Date("2027-03-01"))).toBeTruthy();

  // Left alone, so it works again once somebody fixes it.
  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2027-03-01");
});

/** A schedule that has run out bills its last period and then stops. */
test("an end date bills the period that falls on it, and no more", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2027-04-01"),
    endsOn: new Date("2027-04-01"),
  });

  await runSubscriptionBilling(new Date("2027-04-02"), {
    organizationId: orgId,
  });
  const billed = await profileNow(sub.id);
  expect(billed?.generatedCount).toBe(1);
  expect(billed?.active).toBe(false);

  // Revived by hand, past its end: it stops without billing.
  await db
    .update(schema.recurringProfiles)
    .set({ active: true, nextRunAt: new Date("2027-05-01") })
    .where(eq(schema.recurringProfiles.id, sub.id));
  await runSubscriptionBilling(new Date("2027-05-02"), {
    organizationId: orgId,
  });
  const stopped = await profileNow(sub.id);
  expect(stopped?.generatedCount).toBe(1);
  expect(stopped?.active).toBe(false);
});

// ---------------------------------------------------------------------------
// What the raise has to leave behind for the rest of the module
// ---------------------------------------------------------------------------

/**
 * The discount sweep reads what this run writes.
 *
 * A discount is applied where the scheduler will find it — the profile's own
 * price — and the sweep then grosses the invoice up in the books: Dr Sales
 * Discounts, Cr Sales Income, so the year's give-away is a figure somebody
 * can read. That handshake runs entirely through `recurring_periods` and the
 * invoice line, and it is the reason this run writes both in the same commit
 * rather than "close enough, in a moment".
 */
test("a discounted subscription bills the discounted price, and the sweep grosses it up", async () => {
  const sub = await subscribe({
    nextRunAt: new Date("2027-06-01"),
    // 20% off 50.00, written onto the profile the way granting writes it.
    unitPriceCents: 4_000,
  });
  await db.insert(subscriptionDiscounts).values({
    organizationId: orgId,
    profileId: sub.id,
    kind: "percent",
    follows: "plan",
    value: 2_000,
    periods: null,
    listUnitPriceCents: 5_000,
    appliedUnitPriceCents: 4_000,
    perPeriodCents: 1_000,
    appliedFrom: new Date("2027-06-01"),
  });

  await runSubscriptionBilling(new Date("2027-06-02"), {
    organizationId: orgId,
  });
  const invoice = await invoiceFor(sub.id, new Date("2027-06-01"));
  // The customer is billed what they pay, never the list price.
  expect(invoice?.totalCents).toBe(4_000);

  const swept = await runDiscounts(new Date("2027-06-03"));
  expect(swept.posted).toBeGreaterThanOrEqual(1);

  const grossing = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(
      eq(
        schema.journalEntries.source,
        `subscription-discount:${invoice?.id as string}`,
      ),
    );
  const debits = grossing.reduce((s, l) => s + l.debitCents, 0);
  const credits = grossing.reduce((s, l) => s + l.creditCents, 0);
  expect(debits).toBe(1_000);
  expect(credits).toBe(1_000);
});

/**
 * Auto-send, and only when the subscription asked for it.
 *
 * Most subscriptions do not: the 03:00 sweep charges the card on file and
 * the customer gets a receipt instead of a bill.
 */
test("an auto-send subscription mails its invoice, and a quiet one does not", async () => {
  const [emailed] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Talkative Member",
      email: `member-${suffix}@example.test`,
      kind: "customer",
    })
    .returning();
  const loud = await subscribe({
    nextRunAt: new Date("2027-07-01"),
    contactId: emailed?.id,
    autoSend: true,
  });
  const quiet = await subscribe({
    nextRunAt: new Date("2027-07-01"),
    contactId: emailed?.id,
    autoSend: false,
  });

  const outbox: { to: string }[] = [];
  const run = await runSubscriptionBilling(new Date("2027-07-02"), {
    organizationId: orgId,
    mailer: {
      send: async (m) => {
        outbox.push({ to: m.to });
      },
    },
  });
  expect(run.issued).toBe(2);
  expect(run.sent).toBe(1);
  expect(outbox).toHaveLength(1);
  expect(outbox[0]?.to).toBe(emailed?.email as string);

  const sent = await invoiceFor(loud.id, new Date("2027-07-01"));
  expect(sent?.published).toBe(true);
  const held = await invoiceFor(quiet.id, new Date("2027-07-01"));
  expect(held?.published).toBe(false);
});

/**
 * Another business's subscription is another business's business.
 *
 * The nightly job bills every organization on the instance, so the org
 * filter is the only thing between them. Proven by asking for one.
 */
test("a run for one business bills only that business", async () => {
  const mine = await subscribe({ nextRunAt: new Date("2027-08-01") });

  const run = await runSubscriptionBilling(new Date("2027-08-02"), {
    organizationId: `${orgId}-somebody-else`,
  });
  expect(run.issued).toBe(0);

  const claims = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, mine.id));
  expect(claims).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// A run that comes back after nights it missed
// ---------------------------------------------------------------------------

/**
 * Four months the job did not run, billed in the one run that did.
 *
 * It used to bill one period a night, so a host down for a season took a
 * season to catch up, with every invoice dated the night it was finally
 * raised. Each period now has its own invoice, dated its own day, in order —
 * and due from the day it was raised, because a customer is not late for a
 * bill the business's own outage held back.
 */
test("a lapse is billed in one run, each period on its own date, oldest first", async () => {
  const sub = await subscribe({ nextRunAt: new Date("2025-09-01") });

  const run = await runSubscriptionBilling(new Date("2025-12-02"), {
    organizationId: orgId,
  });
  expect(run.issued).toBe(4);

  // Thirty days, the default terms, from the day they were raised.
  const due = defaultDueDate(dayIn(new Date(), null)).toISOString();
  const days = ["2025-09-01", "2025-10-01", "2025-11-01", "2025-12-01"];
  const numbers: string[] = [];
  for (const iso of days) {
    const invoice = await invoiceFor(sub.id, new Date(iso));
    expect(invoice?.issueDate?.toISOString().slice(0, 10)).toBe(iso);
    expect(invoice?.dueDate?.toISOString()).toBe(due);
    // And the books say the same day the document does.
    const [entry] = await db
      .select({ postedOn: schema.journalEntries.postedOn })
      .from(schema.journalEntries)
      .where(eq(schema.journalEntries.source, `invoice:${invoice?.id}`));
    expect(String(entry?.postedOn).slice(0, 10)).toBe(iso);
    numbers.push(invoice?.number ?? "");
  }
  // Raised oldest first.
  expect([...numbers].sort()).toEqual(numbers);

  const after = await profileNow(sub.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2026-01-01");
  expect(after?.generatedCount).toBe(4);

  // The same night again bills nothing.
  const again = await runSubscriptionBilling(new Date("2025-12-02"), {
    organizationId: orgId,
  });
  expect(again.issued).toBe(0);
  const claims = await db
    .select()
    .from(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.profileId, sub.id));
  expect(claims).toHaveLength(4);
});

/** A year a night, and the rest the next night, still oldest first. */
test("a catch-up stops at its cap and carries on the next night", async () => {
  const sub = await subscribe({ nextRunAt: new Date("2024-01-01") });
  const now = new Date("2025-06-02");

  const first = await runSubscriptionBilling(now, { organizationId: orgId });
  expect(first.issued).toBe(CATCH_UP_LIMIT);
  expect((await profileNow(sub.id))?.nextRunAt.toISOString().slice(0, 10)).toBe(
    "2025-01-01",
  );

  const second = await runSubscriptionBilling(now, { organizationId: orgId });
  expect(second.issued).toBe(6);
  expect((await profileNow(sub.id))?.nextRunAt.toISOString().slice(0, 10)).toBe(
    "2025-07-01",
  );
});

/**
 * The preview says what the catch-up will raise, before it raises it.
 *
 * "Tonight's billing" showed only the oldest missed period, so a subscription
 * eighteen months behind read as one invoice when the run was about to send
 * twelve. Each one is listed with the days and the total the run then uses, and
 * the six past the cap are named as the next night's.
 */
test("tonight's preview lists every invoice the catch-up raises, and what is left", async () => {
  const [tax] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `QST catch-up ${suffix}`,
      rateBp: 998,
      ratePpm: QST_PPM,
      regime: "ca",
    })
    .returning();
  const sub = await subscribe({
    nextRunAt: new Date("2024-01-01"),
    taxRatePpm: QST_PPM,
    taxRateBp: 998,
    taxDefinitionId: tax?.id,
  });
  const now = new Date("2025-06-02");

  const preview = await tonightsRun(orgId, now);
  const row = preview.find((r) => r.profileId === sub.id);
  expect(row?.invoices).toHaveLength(CATCH_UP_LIMIT);
  expect(row?.more).toBe(6);

  await runSubscriptionBilling(now, { organizationId: orgId });

  // What it said is what arrived: each period's day, due date and total.
  for (const planned of row?.invoices ?? []) {
    const invoice = await invoiceFor(sub.id, planned.from);
    expect(invoice?.issueDate?.toISOString()).toBe(
      planned.issueDate.toISOString(),
    );
    expect(invoice?.dueDate?.toISOString()).toBe(planned.dueDate.toISOString());
    expect(invoice?.totalCents).toBe(planned.money.totalCents);
  }
  expect(row?.invoices[0]?.money.totalCents).toBe(5_499);
  expect(row?.invoices.map((i) => i.from.toISOString().slice(0, 10))).toEqual(
    Array.from(
      { length: 12 },
      (_, m) => `2024-${String(m + 1).padStart(2, "0")}-01`,
    ),
  );

  // And the next night's preview is the six that were left, with none after.
  const next = (await tonightsRun(orgId, now)).find(
    (r) => r.profileId === sub.id,
  );
  expect(next?.invoices).toHaveLength(6);
  expect(next?.more).toBe(0);
});

// ---------------------------------------------------------------------------
// And something actually calls it
// ---------------------------------------------------------------------------

/**
 * Built, correct, unreachable — this project's most reliable bug class, and
 * exactly the shape the defect took the first time: the billing existed, in
 * Pro, and nothing on a Free instance ever called it. A run nobody schedules
 * is the same silence as a run nobody wrote.
 */
test("the billing run is on the clock at 02:00, and stops when the licence does", async () => {
  const jobs: { name: string; cron?: string; handler: () => unknown }[] = [];
  registerForTest(subscriptions, undefined, () => true, {
    registerJob: (job) => jobs.push(job),
  });

  const billing = jobs.find((j) => j.name === "subscriptions-billing");
  expect(billing).toBeTruthy();
  // An hour before the charging sweep, so the cards are put to documents
  // that already exist and are already in the books.
  expect(billing?.cron).toBe("0 2 * * *");
  expect(jobs.find((j) => j.name === "subscriptions-autopay")?.cron).toBe(
    "0 3 * * *",
  );

  // Re-checked per run, not only at load: a licence that lapses mid-month
  // stops raising invoices rather than doing unpaid-for work until restart.
  const lapsed: { name: string; handler: () => unknown }[] = [];
  registerForTest(subscriptions, undefined, () => false, {
    registerJob: (job) => lapsed.push(job),
  });
  const refused = lapsed.find((j) => j.name === "subscriptions-billing");
  expect(await refused?.handler()).toEqual({
    issued: 0,
    sent: 0,
    ended: 0,
    skipped: [],
  });
});

/**
 * A figure too big for where it is kept.
 *
 * Two thousand seats of a $10,000 plan is $20M a month, and four thousand is
 * past the most a 32-bit column holds. That period failed in the database,
 * which is not a money error, so it ended the night's run: every subscription
 * due after it went unbilled too.
 */
test("a period past what an invoice keeps skips one subscription, not the run", async () => {
  const big = await subscribe({
    nextRunAt: new Date("2027-03-01"),
    quantity: 4_000,
    unitPriceCents: 1_000_000,
  });
  const ordinary = await subscribe({ nextRunAt: new Date("2027-03-01") });

  const run = await runSubscriptionBilling(new Date("2027-03-02"), {
    organizationId: orgId,
  });
  expect(run.skipped.some((s) => s.profileId === big.id)).toBe(true);
  expect(await invoiceFor(ordinary.id, new Date("2027-03-01"))).toBeTruthy();
  // And left due, so it bills once somebody puts it right.
  const after = await profileNow(big.id);
  expect(after?.nextRunAt.toISOString().slice(0, 10)).toBe("2027-03-01");
});
