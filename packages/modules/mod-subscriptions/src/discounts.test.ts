import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import { postInvoiceIssued } from "@sentrello/db/ledger";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { lineTotals } from "@sentrello/db/money";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { discountedUnitPrice, runDiscounts } from "./discounts";
import subscriptions from "./index";
import { subscriptionDiscounts } from "./schema";

/**
 * Discounts, proven where they matter: on the profile the scheduler bills,
 * on the invoice the customer pays, and in the books.
 *
 * The scheduler lives outside this repository, so where a test needs a
 * billed period it writes exactly what the scheduler writes — the invoice,
 * its one line at the profile's current price, the issue entry, the period
 * row — and asserts from there. The invoice arithmetic itself is asserted
 * through `lineTotals`, the same function the scheduler calls, so the cents
 * proven here are the cents a customer would be billed.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(subscriptions);

const DAY_MS = 24 * 60 * 60 * 1000;
const daysOn = (n: number, from = new Date()) =>
  new Date(from.getTime() + n * DAY_MS);

let orgId: string;
let userId: string;
let headers: Headers;
let contactId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `discounts-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Discounts ${suffix}`, slug: `discounts-${suffix}` },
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
      name: "Pemberton Pool Care",
      email: "office@pemberton.test",
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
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
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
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

async function makeSubscription(
  priceCents: number,
  body: Record<string, unknown> = {},
) {
  const plan = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Wash ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: priceCents,
      billingInterval: "monthly",
    }),
  });
  expect(plan.status).toBe(201);
  const { plan: made } = (await plan.json()) as { plan: { id: string } };
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: made.id, ...body }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: { id: string; nextRunAt: string };
  };
  return subscription;
}

async function grant(id: string, body: Record<string, unknown>) {
  return app.request(`http://localhost/api/subscriptions/${id}/discount`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function makePlan(priceCents: number) {
  const res = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Plan ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: priceCents,
      billingInterval: "monthly",
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { plan: { id: string } }).plan;
}

async function change(id: string, body: Record<string, unknown>) {
  return app.request(`http://localhost/api/subscriptions/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

async function profileRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, id));
  if (!row) throw new Error("profile disappeared");
  return row;
}

async function discountRow(profileId: string) {
  const [row] = await db
    .select()
    .from(subscriptionDiscounts)
    .where(eq(subscriptionDiscounts.profileId, profileId))
    .orderBy(subscriptionDiscounts.startedAt);
  return row;
}

/**
 * What the scheduler writes when it bills a period: invoice, one line at the
 * profile's current price, issue entry, period row.
 */
async function billed(profileId: string, issuedOn: Date): Promise<string> {
  const profile = await profileRow(profileId);
  const line = {
    quantity: profile.quantity ?? 1,
    unitPrice: profile.unitPriceCents as number,
    taxRatePpm: profile.taxRatePpm ?? 0,
  };
  const totals = lineTotals([line]);
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `SUB-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: issuedOn,
      dueDate: daysOn(30, issuedOn),
      subtotalCents: totals.subtotal,
      taxCents: totals.tax,
      totalCents: totals.total,
    })
    .returning();
  if (!invoice) throw new Error("could not raise test invoice");
  await db.insert(schema.invoiceLines).values({
    invoiceId: invoice.id,
    description: "Subscription",
    quantity: line.quantity,
    unitPriceCents: line.unitPrice,
    taxRatePpm: line.taxRatePpm,
  });
  await postInvoiceIssued(orgId, { ...invoice, taxCents: totals.tax });
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId,
    periodStart: issuedOn,
    periodEnd: daysOn(30, issuedOn),
    invoiceId: invoice.id,
  });
  return invoice.id;
}

/** Σdebits − Σcredits across this business's ledger. Zero or the books lie. */
async function trialBalance(): Promise<number> {
  const [row] = await db
    .select({
      drift: sql<number>`coalesce(sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents}), 0)::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  return row?.drift ?? 0;
}

/** The balance one account carries, debit-positive. */
async function accountBalance(code: string): Promise<number> {
  const [row] = await db
    .select({
      balance: sql<number>`coalesce(sum(${schema.journalLines.debitCents} - ${schema.journalLines.creditCents}), 0)::int`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.accounts.code, code),
      ),
    );
  return row?.balance ?? 0;
}

// ---------------------------------------------------------------------------
// The arithmetic, before anything touches a database
// ---------------------------------------------------------------------------

test("a percentage comes off each unit, rounded the way the Shop rounds", () => {
  // 20% of 4,999 is 999.8 → 1,000 off, per seat.
  expect(discountedUnitPrice("percent", 2_000, 4_999, 1)).toEqual({
    appliedUnitPriceCents: 3_999,
    perPeriodCents: 1_000,
  });
  // Five seats each lose the same 500, so the line is exact at any quantity.
  expect(discountedUnitPrice("percent", 1_000, 5_000, 5)).toEqual({
    appliedUnitPriceCents: 4_500,
    perPeriodCents: 2_500,
  });
  // 100% is free, never negative.
  expect(discountedUnitPrice("percent", 10_000, 2_500, 1)).toEqual({
    appliedUnitPriceCents: 0,
    perPeriodCents: 2_500,
  });
  expect(discountedUnitPrice("percent", 10_001, 2_500, 1)).toHaveProperty(
    "error",
  );
});

test("an amount off is off the bill, and must divide by the seats", () => {
  expect(discountedUnitPrice("fixed", 500, 2_500, 1)).toEqual({
    appliedUnitPriceCents: 2_000,
    perPeriodCents: 500,
  });
  // 6.00 across three seats is 2.00 each; 5.00 across three is nobody's cents.
  expect(discountedUnitPrice("fixed", 600, 2_500, 3)).toEqual({
    appliedUnitPriceCents: 2_300,
    perPeriodCents: 600,
  });
  expect(discountedUnitPrice("fixed", 500, 2_500, 3)).toHaveProperty("error");
  // More than the price is the price: a mistyped amount must not owe money.
  expect(discountedUnitPrice("fixed", 99_999, 2_500, 1)).toEqual({
    appliedUnitPriceCents: 0,
    perPeriodCents: 2_500,
  });
});

// ---------------------------------------------------------------------------
// The discount reaching the invoice
// ---------------------------------------------------------------------------

test("a percentage discount reduces the next invoice by the right cents", async () => {
  const sub = await makeSubscription(5_000);
  const res = await grant(sub.id, { kind: "percent", value: 2_000 });
  expect(res.status).toBe(201);

  const profile = await profileRow(sub.id);
  expect(profile.unitPriceCents).toBe(4_000);

  // Billed exactly as the scheduler bills: quantity × the profile's price.
  const totals = lineTotals([
    {
      quantity: profile.quantity,
      unitPrice: profile.unitPriceCents as number,
      taxRatePpm: 0,
    },
  ]);
  expect(totals.total).toBe(4_000);
});

test("a fixed discount reduces the right invoice by the right cents, tax on what is paid", async () => {
  const sub = await makeSubscription(2_500);
  // The named rate is on the subscription in real life; set it directly here.
  await db
    .update(schema.recurringProfiles)
    .set({ taxRatePpm: 88_750 })
    .where(eq(schema.recurringProfiles.id, sub.id));

  const res = await grant(sub.id, { kind: "fixed", value: 500, periods: 3 });
  expect(res.status).toBe(201);
  const profile = await profileRow(sub.id);
  expect(profile.unitPriceCents).toBe(2_000);

  // Tax is charged on the discounted 20.00, not the listed 25.00:
  // 8.875% of 2,000 is 177.5 → 178, total 2,178.
  const totals = lineTotals([
    { quantity: 1, unitPrice: 2_000, taxRatePpm: 88_750 },
  ]);
  expect(totals.tax).toBe(178);
  expect(totals.total).toBe(2_178);
});

test("five seats at 10% off bill an exact line", async () => {
  const sub = await makeSubscription(5_000, { quantity: 5 });
  const res = await grant(sub.id, { kind: "percent", value: 1_000 });
  expect(res.status).toBe(201);
  const profile = await profileRow(sub.id);
  expect(profile.unitPriceCents).toBe(4_500);
  expect(
    lineTotals([
      {
        quantity: 5,
        unitPrice: profile.unitPriceCents as number,
        taxRatePpm: 0,
      },
    ]).total,
  ).toBe(22_500);
});

test("an amount that does not divide by the seats is refused, not rounded", async () => {
  const sub = await makeSubscription(5_000, { quantity: 3 });
  const res = await grant(sub.id, { kind: "fixed", value: 500 });
  expect(res.status).toBe(400);
  // And the price was not touched.
  expect((await profileRow(sub.id)).unitPriceCents).toBe(5_000);
});

test("one discount at a time", async () => {
  const sub = await makeSubscription(3_000);
  expect((await grant(sub.id, { kind: "percent", value: 500 })).status).toBe(
    201,
  );
  expect((await grant(sub.id, { kind: "fixed", value: 100 })).status).toBe(409);
});

// ---------------------------------------------------------------------------
// Duration: for a number of periods, then full price again
// ---------------------------------------------------------------------------

test("a time-limited discount stops at the right period", async () => {
  const sub = await makeSubscription(4_000);
  const res = await grant(sub.id, { kind: "fixed", value: 500, periods: 2 });
  expect(res.status).toBe(201);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_500);

  // One discounted period billed: the discount stands.
  await billed(sub.id, new Date());
  await runDiscounts(new Date());
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_500);
  expect((await discountRow(sub.id))?.endedAt).toBeNull();

  // The second — the last it covers — billed: the sweep restores the price.
  await billed(sub.id, daysOn(30));
  const swept = await runDiscounts(new Date());
  expect(swept.expired).toBe(1);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(4_000);
  const spent = await discountRow(sub.id);
  expect(spent?.endReason).toBe("expired");

  // So the third period bills full price — the scheduler reads the profile.
  expect(
    lineTotals([{ quantity: 1, unitPrice: 4_000, taxRatePpm: 0 }]).total,
  ).toBe(4_000);
});

test("removing a discount restores the list price", async () => {
  const sub = await makeSubscription(3_000);
  await grant(sub.id, { kind: "percent", value: 5_000 });
  expect((await profileRow(sub.id)).unitPriceCents).toBe(1_500);

  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}/discount`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_000);
  expect((await discountRow(sub.id))?.endReason).toBe("removed");

  /*
   * And the list says so, which it never did.
   *
   * `endReason` was written here and read by nothing: the subscriptions list
   * joins only the discount that stands, so a customer who had been on fifty per
   * cent off showed no trace of it the moment it ended — on the panel where
   * somebody decides whether to give it again, and where "removed" and "it ran
   * out" are different decisions.
   */
  const listed = await app.request("http://localhost/api/subscriptions", {
    headers,
  });
  const body = (await listed.json()) as {
    subscriptions: {
      id: string;
      lastDiscount: { endReason: string | null; value: number | null } | null;
    }[];
  };
  const mine = body.subscriptions.find((row) => row.id === sub.id);
  expect(mine?.lastDiscount?.endReason).toBe("removed");
  expect(mine?.lastDiscount?.value).toBe(5_000);
});

test("a price set by hand supersedes the discount and is never clobbered", async () => {
  const sub = await makeSubscription(6_000);
  await grant(sub.id, { kind: "fixed", value: 1_000, periods: 1 });
  expect((await profileRow(sub.id)).unitPriceCents).toBe(5_000);

  // The business agrees a fresh price mid-discount.
  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ unitPriceCents: 4_200 }),
    },
  );
  expect(res.status).toBe(200);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(4_200);
  expect((await discountRow(sub.id))?.endReason).toBe("superseded");

  // And no later sweep "restores" the stale 6,000 over today's agreement.
  await runDiscounts(daysOn(60));
  expect((await profileRow(sub.id)).unitPriceCents).toBe(4_200);
});

// ---------------------------------------------------------------------------
// The books
// ---------------------------------------------------------------------------

test("a discounted invoice's entries balance and name what was given away", async () => {
  // Flush earlier tests' unposted periods, so the deltas below are this
  // invoice's alone.
  await runDiscounts(new Date());

  const sub = await makeSubscription(5_000);
  await grant(sub.id, { kind: "percent", value: 2_000 });
  const invoiceId = await billed(sub.id, new Date());

  const before = await accountBalance("4100");
  const posted = await runDiscounts(new Date());
  expect(posted.posted).toBe(1);

  // Balanced through issue and grossing alike.
  expect(await trialBalance()).toBe(0);
  // Sales Discounts carries the 1,000 given away, debit-positive...
  expect((await accountBalance("4100")) - before).toBe(1_000);
  // ...and the grossing entry names the invoice it belongs to.
  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `subscription-discount:${invoiceId}`),
      ),
    );
  expect(entry).toBeDefined();

  // Run twice, posted once: the sweep is idempotent.
  const again = await runDiscounts(new Date());
  expect(again.posted).toBe(0);
  expect(await trialBalance()).toBe(0);
});

/**
 * Two sweeps at once post one entry.
 *
 * The sweep asked whether the entry existed and then posted it, on separate
 * connections, so two overlapping runs both found none and both posted: the
 * discount grossed up twice and Sales Discounts doubled.
 */
test("two sweeps running together gross an invoice up once", async () => {
  await runDiscounts(new Date());

  const sub = await makeSubscription(5_000);
  await grant(sub.id, { kind: "percent", value: 2_000 });
  const invoiceId = await billed(sub.id, new Date());

  await Promise.all([runDiscounts(new Date()), runDiscounts(new Date())]);

  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `subscription-discount:${invoiceId}`),
      ),
    );
  expect(entries).toHaveLength(1);
  expect(await trialBalance()).toBe(0);
});

test("income reads gross: what was earned and what was given away, separately", async () => {
  const incomeBefore = await accountBalance("4000");
  const discountsBefore = await accountBalance("4100");

  const sub = await makeSubscription(10_000);
  await grant(sub.id, { kind: "fixed", value: 2_500 });
  await billed(sub.id, new Date());
  await runDiscounts(new Date());

  // Income credit-positive: issue entry credited 7,500, grossing added 2,500.
  expect(incomeBefore - (await accountBalance("4000"))).toBe(10_000);
  expect((await accountBalance("4100")) - discountsBefore).toBe(2_500);
  expect(await trialBalance()).toBe(0);
});

// ---------------------------------------------------------------------------
// Doors
// ---------------------------------------------------------------------------

test("somebody else's subscription is not found", async () => {
  const res = await grant(crypto.randomUUID(), {
    kind: "percent",
    value: 1_000,
  });
  expect(res.status).toBe(404);
});

test("without the module, the discount routes do not exist", async () => {
  const lapsed = registerForTest(subscriptions, createModuleApp(), () => false);
  const res = await lapsed.request(
    `http://localhost/api/subscriptions/${crypto.randomUUID()}/discount`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// What a change of terms does to a discount that is standing
// ---------------------------------------------------------------------------

/**
 * Two discounts that look identical on a screen end differently when the
 * subscriber moves, so which kind it is has to be said when it is given.
 *
 * What made this worth a column rather than a coin toss: a discount left
 * standing against a price nothing bills any more never matches another
 * invoice. A three-month offer never reaches its third month, never expires,
 * and then refuses the business the discount it promised instead — "a
 * discount already stands", for ever, on an offer that ended in the spring.
 */

test("an offer on a plan ends when the subscriber leaves the plan", async () => {
  const sub = await makeSubscription(4_000);
  // No `follows`: an offer on a plan is what a discount usually is.
  expect(
    (await grant(sub.id, { kind: "percent", value: 1_000, periods: 3 })).status,
  ).toBe(201);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_600);
  await billed(sub.id, new Date());

  const bigger = await makePlan(6_000);
  expect((await change(sub.id, { planItemId: bigger.id })).status).toBe(200);

  // The offer was on the plan they left, so it went with it — at the new
  // plan's own price, not a "restored" 4,000 nobody agreed to.
  expect((await discountRow(sub.id))?.endReason).toBe("superseded");
  expect((await profileRow(sub.id)).unitPriceCents).toBe(6_000);

  // And the business can give them whatever the new plan's offer is, which
  // an open discount left lying about would have refused.
  expect((await grant(sub.id, { kind: "percent", value: 500 })).status).toBe(
    201,
  );
});

test("a discount given to the customer survives a plan change, re-priced", async () => {
  const sub = await makeSubscription(4_000);
  expect(
    (
      await grant(sub.id, {
        kind: "percent",
        value: 1_000,
        periods: 3,
        follows: "customer",
      })
    ).status,
  ).toBe(201);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_600);
  // One of the three months used.
  await billed(sub.id, new Date());

  const bigger = await makePlan(6_000);
  expect((await change(sub.id, { planItemId: bigger.id })).status).toBe(200);

  /*
   * Moving somebody onto a bigger plan is not the business withdrawing an
   * apology. The discount carries, priced against what they now pay — and
   * the months already used stay used, so "three months at 10% off" is three
   * months and not five.
   */
  const carried = await discountRow(sub.id);
  expect(carried?.endedAt).toBeNull();
  expect(carried?.listUnitPriceCents).toBe(6_000);
  expect(carried?.appliedUnitPriceCents).toBe(5_400);
  expect(carried?.periods).toBe(2);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(5_400);

  // The two months it has left, then full price on the new plan.
  await billed(sub.id, daysOn(1));
  await billed(sub.id, daysOn(31));
  const swept = await runDiscounts(daysOn(40));
  expect(swept.expired).toBe(1);
  expect((await discountRow(sub.id))?.endReason).toBe("expired");
  expect((await profileRow(sub.id)).unitPriceCents).toBe(6_000);
  expect(await trialBalance()).toBe(0);
});

test("an amount off the bill stays that amount when the seat count changes", async () => {
  const sub = await makeSubscription(4_000);
  // 5.00 off the month, agreed at one seat.
  expect(
    (await grant(sub.id, { kind: "fixed", value: 500, periods: 6 })).status,
  ).toBe(201);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_500);

  expect((await change(sub.id, { quantity: 2 })).status).toBe(200);

  /*
   * A seat count is not a plan change, so the discount stands — but it has to
   * be re-priced, because it comes off the *bill*. Left at 500 a seat it
   * silently became 10.00 off a month, which is the business giving away
   * twice what it agreed because somebody added a seat.
   */
  const after = await discountRow(sub.id);
  expect(after?.endedAt).toBeNull();
  expect(after?.perPeriodCents).toBe(500);
  expect(after?.appliedUnitPriceCents).toBe(3_750);
  const profile = await profileRow(sub.id);
  expect(profile.unitPriceCents).toBe(3_750);
  expect(profile.quantity).toBe(2);
  // Two seats at 37.50 is 75.00, which is 80.00 less the 5.00 agreed.
  expect(
    lineTotals([{ quantity: 2, unitPrice: 3_750, taxRatePpm: 0 }]).total,
  ).toBe(7_500);
});

test("a seat count an amount off cannot divide by is refused, not rounded", async () => {
  const sub = await makeSubscription(4_000);
  expect((await grant(sub.id, { kind: "fixed", value: 500 })).status).toBe(201);

  const res = await change(sub.id, { quantity: 3 });
  expect(res.status).toBe(400);
  // The same rule the discount was given under, applied to the change that
  // would have broken it — and nothing moved.
  expect((await profileRow(sub.id)).quantity).toBe(1);
  expect((await profileRow(sub.id)).unitPriceCents).toBe(3_500);
});

test("an amount off past what a column keeps is refused by name, not with a server error", async () => {
  // Capped at the price for the bill, and still kept as typed: the figure
  // itself reached Postgres as "integer out of range".
  const sub = await makeSubscription(3_000);
  const res = await grant(sub.id, { kind: "fixed", value: 3_000_000_000 });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("value");
});
