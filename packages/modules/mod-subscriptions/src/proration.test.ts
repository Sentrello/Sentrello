import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { creditBalanceFor } from "@sentrello/db/customer-credit";
import { postInvoiceIssued } from "@sentrello/db/ledger";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { lineTotals } from "@sentrello/db/money";
import { registerForTest } from "@sentrello/module-sdk";
import { runAutopay } from "./autopay";
import subscriptions from "./index";
import { PRORATION_POLICIES, prorate, remainingDays } from "./proration";
import {
  planChanges,
  subscriptionDiscounts,
  subscriptionSettings,
} from "./schema";

/**
 * Today, at ten in the morning, because the sweep asks what hour it is.
 *
 * Dunning holds its letter and its card attempt until eight in the morning where
 * the business is, so a run driven by the wall clock does nothing between
 * midnight and eight — green all afternoon, red overnight. `autopay.test.ts`
 * failed exactly that way the first time anything ran after midnight.
 */
function businessMorning(): Date {
  const at = new Date();
  at.setUTCHours(10, 0, 0, 0);
  return at;
}

/**
 * Proration, proven on the numbers a customer would argue with.
 *
 * The arithmetic is asserted twice over: once against the pure function, and
 * once against `lineTotals` — the same function the platform's own invoice
 * builder calls — so the cents quoted and the cents on the document cannot
 * drift apart without a test noticing.
 *
 * The scheduler that raises a period's invoice lives outside this repository,
 * so where a test needs a billed period it writes exactly what the scheduler
 * writes: the invoice, its one line at the profile's price, the issue entry,
 * and the `recurring_periods` row that says which period it paid for.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(subscriptions);

const DAY_MS = 24 * 60 * 60 * 1000;
/** Midnight UTC of the day we are in, so day counts are not clock-dependent. */
const TODAY = (() => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
})();
const daysOn = (n: number, from: Date = TODAY) =>
  new Date(from.getTime() + n * DAY_MS);

/** Quebec's QST: 9.975%, which has no whole number of basis points. */
const QST_PPM = 99_750;

let orgId: string;
let userId: string;
let headers: Headers;
let contactId: string;
let taxId: string;
let standardPlanId: string;
let premiumPlanId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `proration-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Proration ${suffix}`, slug: `proration-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Trois-Rivières Window Cleaning",
      email: "compta@trois-rivieres.test",
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;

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
  if (!tax) throw new Error("could not create the tax definition");
  taxId = tax.id;

  const plans = await db
    .insert(schema.billableItems)
    .values([
      {
        organizationId: orgId,
        name: "Standard round",
        unitPriceCents: 5000,
        unit: "subscription",
        kind: "service",
        taxDefinitionId: taxId,
        billingInterval: "monthly",
        billingIntervalCount: 1,
      },
      {
        organizationId: orgId,
        name: "Premium round",
        unitPriceCents: 8000,
        unit: "subscription",
        kind: "service",
        taxDefinitionId: taxId,
        billingInterval: "monthly",
        billingIntervalCount: 1,
      },
    ])
    .returning();
  standardPlanId = plans[0]?.id as string;
  premiumPlanId = plans[1]?.id as string;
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
    [planChanges, planChanges.organizationId],
    [subscriptionDiscounts, subscriptionDiscounts.organizationId],
    [subscriptionSettings, subscriptionSettings.organizationId],
    [schema.customerCredits, schema.customerCredits.organizationId],
    [schema.ledgerSettings, schema.ledgerSettings.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.taxDefinitions, schema.taxDefinitions.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

// ---------------------------------------------------------------------------
// The arithmetic, with nothing in the room but numbers
// ---------------------------------------------------------------------------

test("an upgrade on day 11 of a 30-day period charges 20 days of the difference", () => {
  const sums = prorate({
    periodStart: new Date("2026-06-01T00:00:00Z"),
    periodEnd: new Date("2026-07-01T00:00:00Z"),
    changeAt: new Date("2026-06-11T09:14:00Z"),
    from: { lineCents: 5000, taxRatePpm: QST_PPM },
    to: { lineCents: 8000, taxRatePpm: QST_PPM },
  });
  expect(sums.daysTotal).toBe(30);
  expect(sums.daysRemaining).toBe(20);
  // 80.00 × 20/30 = 53.33, less 50.00 × 20/30 = 33.33 already paid for them.
  expect(sums.newChargeCents).toBe(5333);
  expect(sums.unusedCents).toBe(3333);
  expect(sums.netCents).toBe(2000);
  // QST on each side, rounded on its own line the way every document rounds.
  expect(sums.taxCents).toBe(200);
  expect(sums.totalCents).toBe(2200);
});

test("the quoted cents are the cents the invoice builder computes", () => {
  const sums = prorate({
    periodStart: new Date("2026-06-01T00:00:00Z"),
    periodEnd: new Date("2026-07-01T00:00:00Z"),
    changeAt: new Date("2026-06-11T09:14:00Z"),
    from: { lineCents: 5000, taxRatePpm: QST_PPM },
    to: { lineCents: 8000, taxRatePpm: QST_PPM },
  });
  // The two lines exactly as `applyProration` builds them.
  const totals = lineTotals([
    { quantity: 1, unitPrice: sums.newChargeCents, taxRatePpm: QST_PPM },
    { quantity: 1, unitPrice: -sums.unusedCents, taxRatePpm: QST_PPM },
  ]);
  expect(totals.subtotal).toBe(sums.netCents);
  expect(totals.tax).toBe(sums.taxCents);
  expect(totals.total).toBe(sums.totalCents);
});

test("a downgrade on the same day owes the subscriber the same 22.00", () => {
  const sums = prorate({
    periodStart: new Date("2026-06-01T00:00:00Z"),
    periodEnd: new Date("2026-07-01T00:00:00Z"),
    changeAt: new Date("2026-06-11T09:14:00Z"),
    from: { lineCents: 8000, taxRatePpm: QST_PPM },
    to: { lineCents: 5000, taxRatePpm: QST_PPM },
  });
  expect(sums.netCents).toBe(-2000);
  expect(sums.taxCents).toBe(-200);
  expect(sums.totalCents).toBe(-2200);
});

test("February is as long as February is, leap year and not", () => {
  const leap = remainingDays(
    new Date("2028-02-01T00:00:00Z"),
    new Date("2028-03-01T00:00:00Z"),
    new Date("2028-02-15T23:59:00Z"),
  );
  expect(leap).toEqual({ daysTotal: 29, daysRemaining: 15 });

  const ordinary = remainingDays(
    new Date("2027-02-01T00:00:00Z"),
    new Date("2027-03-01T00:00:00Z"),
    new Date("2027-02-15T23:59:00Z"),
  );
  expect(ordinary).toEqual({ daysTotal: 28, daysRemaining: 14 });

  // The same money, split over a different number of days.
  const inLeap = prorate({
    periodStart: new Date("2028-02-01T00:00:00Z"),
    periodEnd: new Date("2028-03-01T00:00:00Z"),
    changeAt: new Date("2028-02-15T12:00:00Z"),
    from: { lineCents: 3000, taxRatePpm: 0 },
    to: { lineCents: 6000, taxRatePpm: 0 },
  });
  // 60.00 × 15/29 = 31.03; 30.00 × 15/29 = 15.52.
  expect(inLeap.newChargeCents).toBe(3103);
  expect(inLeap.unusedCents).toBe(1552);
  expect(inLeap.totalCents).toBe(1551);
});

test("a change on the renewal boundary itself owes nothing either way", () => {
  const sums = prorate({
    periodStart: new Date("2026-06-01T00:00:00Z"),
    periodEnd: new Date("2026-07-01T00:00:00Z"),
    changeAt: new Date("2026-07-01T00:00:00Z"),
    from: { lineCents: 8000, taxRatePpm: QST_PPM },
    to: { lineCents: 5000, taxRatePpm: QST_PPM },
  });
  expect(sums.daysRemaining).toBe(0);
  expect(sums.totalCents).toBe(0);
});

// ---------------------------------------------------------------------------
// The subscription, the period, and the money
// ---------------------------------------------------------------------------

/**
 * A subscription that has been billed for the period it is in — the invoice,
 * its line, its issue entry and the claimed period — exactly as the
 * scheduler leaves them.
 */
async function billedSubscription(opts: {
  planItemId: string;
  unitPriceCents: number;
  quantity?: number;
  startedDaysAgo: number;
  periodDays: number;
  paid?: boolean;
  /** A subscriber of their own, where another test's open invoice would interfere. */
  contactId?: string;
}) {
  const who = opts.contactId ?? contactId;
  const periodStart = daysOn(-opts.startedDaysAgo);
  const periodEnd = daysOn(opts.periodDays - opts.startedDaysAgo);
  const quantity = opts.quantity ?? 1;

  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId: who,
      name: "Premium round",
      planItemId: opts.planItemId,
      quantity,
      unitPriceCents: opts.unitPriceCents,
      taxRatePpm: QST_PPM,
      taxRateBp: 998,
      taxDefinitionId: taxId,
      currency: "USD",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: periodEnd,
      billedThroughAt: periodEnd,
      status: "active",
      startedAt: periodStart,
    })
    .returning();
  if (!profile) throw new Error("no profile");

  const totals = lineTotals([
    { quantity, unitPrice: opts.unitPriceCents, taxRatePpm: QST_PPM },
  ]);
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId: who,
      number: `INV-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: periodStart,
      subtotalCents: totals.subtotal,
      taxCents: totals.tax,
      totalCents: totals.total,
    })
    .returning();
  if (!invoice) throw new Error("no invoice");
  await db.insert(schema.invoiceLines).values({
    invoiceId: invoice.id,
    description: "Premium round",
    quantity,
    unitPriceCents: opts.unitPriceCents,
    taxDefinitionId: taxId,
    taxRateBp: 998,
    taxRatePpm: QST_PPM,
  });
  await postInvoiceIssued(
    orgId,
    invoice,
    `Recurring invoice ${invoice.number}`,
  );
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId: profile.id,
    periodStart,
    periodEnd,
    invoiceId: invoice.id,
  });
  if (opts.paid) {
    await db.insert(schema.payments).values({
      organizationId: orgId,
      invoiceId: invoice.id,
      amountCents: totals.total,
      method: "stripe",
      gatewayRef: `pi_${crypto.randomUUID().slice(0, 8)}`,
    });
    await db
      .update(schema.invoices)
      .set({ status: "paid" })
      .where(eq(schema.invoices.id, invoice.id));
  }
  return { profile, invoice, periodStart, periodEnd };
}

/** Every debit and credit this business has posted, which must be equal. */
async function trialBalance() {
  const [row] = await db
    .select({
      debits: sql<number>`coalesce(sum(${schema.journalLines.debitCents}), 0)::int`,
      credits: sql<number>`coalesce(sum(${schema.journalLines.creditCents}), 0)::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  return row ?? { debits: 0, credits: 0 };
}

const patch = (id: string, body: Record<string, unknown>) =>
  app.request(`/api/subscriptions/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });

test("a business that has said nothing changes plans from the next period", async () => {
  const read = await app.request("/api/subscriptions/proration/settings", {
    headers,
  });
  expect(read.status).toBe(200);
  expect((await read.json()).policy).toBe("next_period");

  const { profile } = await billedSubscription({
    planItemId: premiumPlanId,
    unitPriceCents: 8000,
    startedDaysAgo: 10,
    periodDays: 30,
  });
  const before = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));

  const res = await patch(profile.id, { planItemId: standardPlanId });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.subscription.unitPriceCents).toBe(5000);
  expect(body.quote.when).toBe("next_period");
  expect(body.quote.totalCents).toBe(0);
  expect(body.quote.renewal.totalCents).toBe(5499); // 50.00 + QST
  expect(body.applied.invoiceId).toBeNull();
  expect(body.applied.creditCents).toBe(0);

  // Nothing was raised and nothing was credited.
  const after = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(after.length).toBe(before.length);
  expect(await creditBalanceFor(orgId, contactId)).toBe(0);
});

test("the policy is stored in the module's own words, and nonsense is refused", async () => {
  const bad = await app.request("/api/subscriptions/proration/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ policy: "create_prorations" }),
  });
  expect(bad.status).toBe(400);

  const ok = await app.request("/api/subscriptions/proration/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ policy: "immediate" }),
  });
  expect(ok.status).toBe(200);
  expect((await ok.json()).policy).toBe("immediate");
});

test("a quote says what changes, what it costs and what the renewal will be", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
  });
  const res = await app.request(
    `/api/subscriptions/${profile.id}/plan-change/quote`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ planItemId: premiumPlanId }),
    },
  );
  expect(res.status).toBe(200);
  const { quote } = await res.json();
  expect(quote.when).toBe("immediate");
  expect(quote.period).toEqual({
    start: quote.period.start,
    end: quote.period.end,
    daysTotal: 30,
    daysRemaining: 20,
  });
  expect(quote.chargeNowCents).toBe(2200);
  expect(quote.creditNowCents).toBe(0);
  expect(quote.renewal.totalCents).toBe(8798); // 80.00 + QST
  expect(quote.says.join(" ")).toContain("22.00 USD is charged today");
  // A quote writes nothing.
  expect(
    await db
      .select({ id: planChanges.id })
      .from(planChanges)
      .where(eq(planChanges.profileId, profile.id)),
  ).toEqual([]);
});

test("an immediate upgrade raises one invoice for the difference, and it balances", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  const res = await patch(profile.id, {
    planItemId: premiumPlanId,
    expectTotalCents: 2200,
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.quote.when).toBe("immediate");
  expect(body.applied.invoiceId).toBeTruthy();
  // No processor is connected in a test, so the invoice waits for its link.
  expect(body.applied.charged).toBe(false);

  const [raised] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, body.applied.invoiceId));
  expect(raised?.subtotalCents).toBe(2000);
  expect(raised?.taxCents).toBe(200);
  expect(raised?.totalCents).toBe(2200);

  const lines = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, body.applied.invoiceId));
  expect(lines.length).toBe(2);
  expect(lines.map((l) => l.unitPriceCents).sort((a, b) => a - b)).toEqual([
    -3333, 5333,
  ]);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

test("an immediate downgrade credits the account and refunds nothing", async () => {
  const before = await creditBalanceFor(orgId, contactId);
  const { profile } = await billedSubscription({
    planItemId: premiumPlanId,
    unitPriceCents: 8000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  const res = await patch(profile.id, { planItemId: standardPlanId });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.quote.totalCents).toBe(-2200);
  expect(body.applied.creditCents).toBe(2200);
  expect(body.applied.invoiceId).toBeNull();
  expect(body.quote.says.join(" ")).toContain("Nothing is refunded");

  expect(await creditBalanceFor(orgId, contactId)).toBe(before + 2200);
  // No payment was made back to anybody: crediting is not refunding.
  const back = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, orgId),
        sql`${schema.payments.amountCents} < 0`,
      ),
    );
  expect(back).toEqual([]);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

test("a double-submitted confirm charges once", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  const [first, second] = await Promise.all([
    patch(profile.id, { planItemId: premiumPlanId }),
    patch(profile.id, { planItemId: premiumPlanId }),
  ]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  const outcomes = [await first.json(), await second.json()];

  const claimed = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claimed.length).toBe(1);
  expect(claimed[0]?.totalCents).toBe(2200);

  const raised = outcomes
    .map((o) => o.applied.invoiceId)
    .filter((id): id is string => Boolean(id));
  expect(raised.length).toBe(1);
  expect(outcomes.filter((o) => o.applied.repeated).length).toBe(1);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

/**
 * Ten different changes at once settle one of them, and the row says which.
 *
 * Each was quoted against the same seat count, so each was a correct figure
 * on its own — and every one of them used to be charged, because the claim's
 * key names the target and ten targets are ten keys. The subscriber paid for
 * nine upgrades they were never on.
 */
test("ten different upgrades sent at once charge exactly one", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      patch(profile.id, { planItemId: standardPlanId, quantity: i + 2 }),
    ),
  );
  const statuses = responses.map((r) => r.status);
  expect(statuses.filter((s) => s === 200)).toHaveLength(1);
  expect(statuses.filter((s) => s === 409)).toHaveLength(9);

  const claimed = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claimed).toHaveLength(1);
  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(after?.quantity).toBe(claimed[0]?.toQuantity as number);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
}, 30_000);

test("ten different downgrades sent at once credit exactly one", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    quantity: 11,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });
  const before = await creditBalanceFor(orgId, contactId);

  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      patch(profile.id, { planItemId: standardPlanId, quantity: i + 1 }),
    ),
  );
  expect(responses.filter((r) => r.status === 200)).toHaveLength(1);

  const claimed = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claimed).toHaveLength(1);
  expect(await creditBalanceFor(orgId, contactId)).toBe(
    before + (claimed[0]?.creditCents ?? 0),
  );
  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(after?.quantity).toBe(claimed[0]?.toQuantity as number);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
}, 30_000);

/**
 * Up, down and up again in one month moves money three times.
 *
 * The claim's key named only the target and the period, so the second upgrade
 * found the first one's slot and was answered as a repeat: Premium for the
 * rest of the month, after a credit for leaving it.
 */
test("upgrade, downgrade, upgrade in one period settles each move", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });
  const before = await creditBalanceFor(orgId, contactId);

  const up = await (
    await patch(profile.id, { planItemId: premiumPlanId })
  ).json();
  const down = await (
    await patch(profile.id, { planItemId: standardPlanId })
  ).json();
  const again = await (
    await patch(profile.id, { planItemId: premiumPlanId })
  ).json();

  expect(up.applied.repeated).toBe(false);
  expect(up.applied.invoiceId).toBeTruthy();
  expect(down.applied.repeated).toBe(false);
  expect(down.applied.creditCents).toBe(2200);
  expect(again.applied.repeated).toBe(false);
  expect(again.applied.invoiceId).toBeTruthy();
  expect(again.applied.invoiceId).not.toBe(up.applied.invoiceId);

  const claimed = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claimed).toHaveLength(3);
  expect(await creditBalanceFor(orgId, contactId)).toBe(before + 2200);
  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

test("ten identical upgrades sent at once charge once and answer the rest as repeats", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      patch(profile.id, { planItemId: premiumPlanId }),
    ),
  );
  expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
  const claimed = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claimed).toHaveLength(1);
  const raised = (await Promise.all(responses.map((r) => r.json())))
    .map((o) => o.applied?.invoiceId)
    .filter(Boolean);
  expect(raised).toHaveLength(1);
}, 30_000);

test("a quote that has gone stale is refused rather than charged", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
  });
  const res = await patch(profile.id, {
    planItemId: premiumPlanId,
    expectTotalCents: 1,
  });
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.quote.totalCents).toBe(2200);
  expect(
    await db
      .select({ id: planChanges.id })
      .from(planChanges)
      .where(eq(planChanges.profileId, profile.id)),
  ).toEqual([]);
});

test("held credit comes off the next subscription invoice before any card", async () => {
  // A subscriber of their own, so no other test's open invoice can absorb it.
  const [mine] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Sherbrooke Gym",
      email: "office@sherbrooke.test",
    })
    .returning();
  if (!mine) throw new Error("no contact");

  // Downgrade a subscription to put credit on the account…
  const { profile } = await billedSubscription({
    contactId: mine.id,
    planItemId: premiumPlanId,
    unitPriceCents: 8000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });
  await patch(profile.id, { planItemId: standardPlanId });
  expect(await creditBalanceFor(orgId, mine.id)).toBe(2200);

  // …then let the next period's invoice arrive, and the sweep run.
  const next = await billedSubscription({
    contactId: mine.id,
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 0,
    periodDays: 30,
  });

  // Instance-wide: every open subscription invoice whose customer is holding
  // credit gets it, which is the point, so this subscriber's 22.00 is a floor.
  const tally = await runAutopay(businessMorning(), null);
  expect(tally.credited).toBeGreaterThanOrEqual(2200);

  const [settled] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, next.invoice.id));
  // 50.00 + QST is 54.99; 22.00 of it was the customer's own money.
  expect(settled?.totalCents).toBe(5499);
  expect(settled?.status).toBe("partial");
  expect(await creditBalanceFor(orgId, mine.id)).toBe(0);

  // Running the sweep again spends nothing twice.
  expect((await runAutopay(businessMorning(), null)).credited).toBe(0);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

/**
 * A cancelled subscription is not a price list.
 *
 * Nothing guarded the plan-change path against a subscription that had
 * already ended, and a subscription cancelled immediately still sits inside
 * the period the scheduler last billed. So changing its plan raised a
 * proration invoice against that period and put it straight to the card on
 * file — a charge, taken automatically, from somebody the business had
 * already stopped billing. The discount route on the same screen has refused
 * this since it was written; this one now agrees with it.
 */
test("a cancelled subscription cannot be changed onto another plan", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });
  await patch(profile.id, { action: "cancel", immediately: true });

  const before = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));

  const res = await patch(profile.id, {
    planItemId: premiumPlanId,
    expectTotalCents: 2200,
  });
  expect(res.status).toBe(409);

  const after = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(after.length).toBe(before.length);
});

/** Shuts the books through a date, which is how a posting is made to throw. */
async function closeTheBooks(through: Date | null) {
  const values = { organizationId: orgId, closedThrough: through };
  await db
    .insert(schema.ledgerSettings)
    .values(values)
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: through },
    });
}

/**
 * The property the happy path cannot see.
 *
 * Make the posting fail and nothing may survive it: no credit on the account,
 * no claim on the change, no half-moved subscription. Every version of this
 * code passed a test that only checked the figures when everything worked.
 */
test("a plan-change credit that cannot post leaves nothing behind, and the next attempt lands", async () => {
  const [mine] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Gatineau Glass",
      email: "compta@gatineau.test",
    })
    .returning();
  if (!mine) throw new Error("no contact");

  const { profile } = await billedSubscription({
    contactId: mine.id,
    planItemId: premiumPlanId,
    unitPriceCents: 8000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  // Closed after the period was billed, so the refusal is the plan change's
  // own posting and not the invoice that set it up.
  await closeTheBooks(new Date());
  const refused = await patch(profile.id, { planItemId: standardPlanId });
  expect(refused.status).toBeGreaterThanOrEqual(400);

  expect(await creditBalanceFor(orgId, mine.id)).toBe(0);
  expect(
    await db
      .select({ id: planChanges.id })
      .from(planChanges)
      .where(eq(planChanges.profileId, profile.id)),
  ).toEqual([]);
  // And the subscriber is still on what they were paying for: a downgrade
  // that kept the money and moved the plan is the failure this closes.
  const [during] = await db
    .select({ unitPriceCents: schema.recurringProfiles.unitPriceCents })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(during?.unitPriceCents).toBe(8000);

  // Books open again: the same change, made again, does the whole job.
  await closeTheBooks(null);
  const ok = await patch(profile.id, { planItemId: standardPlanId });
  expect(ok.status).toBe(200);
  expect((await ok.json()).applied.creditCents).toBe(2200);
  expect(await creditBalanceFor(orgId, mine.id)).toBe(2200);

  const claims = await db
    .select()
    .from(planChanges)
    .where(eq(planChanges.profileId, profile.id));
  expect(claims).toHaveLength(1);
  expect(claims[0]?.state).toBe("applied");
  expect(claims[0]?.creditCents).toBe(2200);

  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(
          schema.journalEntries.source,
          `subscription-plan-change:${claims[0]?.id}`,
        ),
      ),
    );
  expect(entries).toHaveLength(1);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

/**
 * The bug that made a discount and a plan change cancel each other out.
 *
 * Two doors priced the same change. The quote went `resolveTarget` →
 * `quoteChange` and never asked what the standing discount did; the PATCH
 * went `changeTerms` → `quoteTerms`, which did. So the screen showed the
 * list-price figure, sent it back as `expectTotalCents`, and the server
 * refused it as stale — correctly, by its own arithmetic. Any subscriber
 * with a discount was stuck on their plan, and each half of it worked
 * perfectly on its own.
 *
 * The quote prices through `quoteTerms` now, which is the same function the
 * change prices through. What this test watches is not the 409: it is the
 * figure. `to.unitPriceCents` is the discounted price the subscriber will
 * actually be billed, and a quote that answered 80.00 there would be a
 * promise the invoice breaks even if the change went through.
 */
test("a discount that follows the customer is on the quote, not only on the change", async () => {
  const { profile } = await billedSubscription({
    planItemId: standardPlanId,
    unitPriceCents: 5000,
    startedDaysAgo: 10,
    periodDays: 30,
    paid: true,
  });

  // 10% off, promised to the person rather than to the plan — so moving
  // plan carries it across instead of quietly withdrawing it.
  const granted = await app.request(
    `/api/subscriptions/${profile.id}/discount`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "percent",
        value: 1_000,
        follows: "customer",
      }),
    },
  );
  expect(granted.status).toBe(201);
  const [discounted] = await db
    .select({ unitPriceCents: schema.recurringProfiles.unitPriceCents })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(discounted?.unitPriceCents).toBe(4500);

  const res = await app.request(
    `/api/subscriptions/${profile.id}/plan-change/quote`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ planItemId: premiumPlanId }),
    },
  );
  expect(res.status).toBe(200);
  const { quote } = await res.json();

  // 80.00 less the 10% they were promised, not 80.00.
  expect(quote.to.unitPriceCents).toBe(7200);
  expect(quote.renewal.totalCents).toBe(7918); // 72.00 + QST

  // The arithmetic the screen is shown, checked against the pure function:
  // 20 of 30 days on 72.00, less the same days already paid for at 45.00.
  const sums = prorate({
    periodStart: new Date(quote.period.start),
    periodEnd: new Date(quote.period.end),
    changeAt: new Date(quote.effectiveAt),
    from: { lineCents: 4500, taxRatePpm: QST_PPM },
    to: { lineCents: 7200, taxRatePpm: QST_PPM },
  });
  expect(quote.totalCents).toBe(sums.totalCents);

  // And the figure the quote showed is one the change accepts: this is the
  // 409 that used to make a discounted subscriber unchangeable.
  const changed = await patch(profile.id, {
    planItemId: premiumPlanId,
    expectTotalCents: quote.totalCents,
  });
  expect(changed.status).toBe(200);
  const body = await changed.json();
  expect(body.subscription.unitPriceCents).toBe(7200);
  expect(body.quote.totalCents).toBe(quote.totalCents);

  // The discount stood through it, re-priced against the new plan's list.
  const [after] = await db
    .select()
    .from(subscriptionDiscounts)
    .where(eq(subscriptionDiscounts.profileId, profile.id));
  expect(after?.endedAt).toBeNull();
  expect(after?.listUnitPriceCents).toBe(8000);
  expect(after?.appliedUnitPriceCents).toBe(7200);

  const { debits, credits } = await trialBalance();
  expect(debits).toBe(credits);
});

/**
 * The screen offers exactly the policies the server will accept.
 *
 * The settings route hands back `policies` and the select is written out by
 * hand, deliberately — the two labels are short because the column is 22rem
 * wide and a sentence gets cut off there. That is a good reason to hardcode
 * the words and no reason at all to hardcode the set: add a third policy here
 * and the screen goes on offering two, while a business that never sees the
 * option cannot tell it exists.
 */
test("the proration select offers every policy, and no other", async () => {
  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/index.tsx`,
  ).text();
  const settings = screen.slice(screen.indexOf("function ProrationSettings"));
  const select = settings.slice(0, settings.indexOf("</Select>"));

  const offered = [...select.matchAll(/<option value="([^"]+)"/g)].map(
    (m) => m[1],
  );
  expect(offered.sort()).toEqual([...PRORATION_POLICIES].sort());
});
