import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import shopModule from "../modules/mod-shop/src/index";
import { shopCustomers } from "../modules/mod-shop/src/schema";
import subscriptionsModule from "../modules/mod-subscriptions/src/index";
import { planChanges } from "../modules/mod-subscriptions/src/schema";

/**
 * A subscriber changing how many seats they pay for, from the shop's own
 * account page.
 *
 * Two modules, one question. The Shop owns the door — is this person signed
 * in, and is this subscription theirs — and the Subscriptions module owns what
 * a change costs, when it is charged, and whether the figure is still the one
 * somebody was shown. That used to be two answers: the account page wrote the
 * new seat count straight onto the subscription, so a customer could move
 * themselves from two seats to twenty with no quote, no proration and none of
 * the policy the business had chosen. The first anybody heard of the price was
 * the card statement.
 *
 * So the scenario is written across both, because the guarantee is across
 * both: nothing is charged that was not quoted first, and nothing is charged
 * twice.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const INSTANCE = `https://seats-${suffix}.example.test`;
const STOREFRONT = `https://www-seats-${suffix}.example.test`;
const REAL_BASE_URL = process.env.SENTRELLO_BASE_URL;

const shop = registerForTest(shopModule);
const subscriptions = registerForTest(subscriptionsModule);
const site = { origin: STOREFRONT, "content-type": "application/json" };

const DAY_MS = 24 * 60 * 60 * 1000;
const UNIT = 1_000;

let orgId: string;
let ownerId: string;
let owner: Headers;
let cookie: string;
let contactId: string;
let profileId: string;

const customerEmail = `seats-${suffix}@example.com`;

/** The account page, as the customer's browser reaches it. */
async function act(body: Record<string, unknown>) {
  const res = await shop.request(
    `http://localhost/api/shop/account/subscriptions/${profileId}`,
    {
      method: "POST",
      headers: { ...site, cookie },
      body: JSON.stringify(body),
    },
  );
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

type Quote = {
  when: string;
  totalCents: number;
  chargeNowCents: number;
  creditNowCents: number;
  renewal: { totalCents: number; quantity: number };
};

const quoteFor = async (quantity: number) => {
  const asked = await act({ action: "quote", quantity });
  expect(asked.status).toBe(200);
  return asked.body.quote as Quote;
};

const profileRow = async () => {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profileId));
  if (!row) throw new Error("the subscription disappeared");
  return row;
};

const invoicesRaised = async () => {
  const rows = await db
    .select({ id: schema.invoices.id, totalCents: schema.invoices.totalCents })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.contactId, contactId),
      ),
    );
  return rows;
};

beforeAll(async () => {
  process.env.SENTRELLO_BASE_URL = INSTANCE;
  for (const [dir, table] of [
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    ["mod-subscriptions", "__drizzle_migrations_subscriptions"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${dir}/drizzle`,
      table,
    );
  }

  const signUp = await signUpAsOwner({
    email: `seats-owner-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Seats ${suffix}`, slug: `seats-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  const saved = await shop.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers: owner,
    body: JSON.stringify({ allowedOrigins: [STOREFRONT], currency: "USD" }),
  });
  if (!saved.ok) throw new Error(`settings did not save: ${saved.status}`);

  resetRateLimits();
  /*
   * A shop with no mail refuses sign-up, so there is mail for this one call:
   * the API-key adapter, with the confirmation caught on its way out.
   */
  const mailWas = {
    key: process.env.RESEND_API_KEY,
    from: process.env.EMAIL_FROM,
    fetch: globalThis.fetch,
  };
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Shop <tests@example.test>";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: "test" }), {
      status: 200,
    })) as unknown as typeof fetch;
  let account: Response;
  try {
    account = await shop.request("http://localhost/api/shop/account/sign-up", {
      method: "POST",
      headers: site,
      body: JSON.stringify({
        email: customerEmail,
        password: "a-long-enough-password",
        name: "Ilse Brandhorst",
      }),
    });
  } finally {
    globalThis.fetch = mailWas.fetch;
    for (const [key, was] of [
      ["RESEND_API_KEY", mailWas.key],
      ["EMAIL_FROM", mailWas.from],
    ] as const) {
      if (was === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = was;
    }
  }
  expect(account.status).toBe(201);
  cookie = (account.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  /*
   * Confirmed, as the email link would leave it. Signing up alone ties the
   * account to nothing (see the shop's customer-accounts tests); what this file
   * is about starts after the inbox has answered.
   */
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Ilse Brandhorst",
      email: customerEmail,
    })
    .returning({ id: schema.contacts.id });
  if (!contact) throw new Error("no contact");
  contactId = contact.id;
  await db.execute(
    sql`update shop.customers set email_confirmed_at = now(), contact_id = ${contactId}
        where organization_id = ${orgId} and email = ${customerEmail}`,
  );

  /*
   * A subscription halfway through a month it has already been billed for —
   * which is the only interesting case, because it is the one where a change
   * either moves money now or does not, depending on what the business chose.
   */
  const now = new Date();
  const periodStart = new Date(now.getTime() - 15 * DAY_MS);
  const periodEnd = new Date(now.getTime() + 15 * DAY_MS);
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId,
      kind: "subscription",
      name: "Wash Club",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: periodEnd,
      quantity: 2,
      unitPriceCents: UNIT,
      status: "active",
      active: true,
    })
    .returning();
  if (!profile) throw new Error("no subscription");
  profileId = profile.id;

  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId,
    periodStart,
    periodEnd,
  });
});

afterAll(async () => {
  if (REAL_BASE_URL === undefined) {
    process.env.SENTRELLO_BASE_URL = undefined;
  } else {
    process.env.SENTRELLO_BASE_URL = REAL_BASE_URL;
  }
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  for (const entry of entries) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  await db.execute(
    sql`delete from shop.customer_sessions where customer_id in
        (select id from shop.customers where organization_id = ${orgId})`,
  );
  await db.delete(shopCustomers).where(eq(shopCustomers.organizationId, orgId));
  const invoices = await invoicesRaised();
  for (const invoice of invoices) {
    await db
      .delete(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  }
  for (const [table, column] of [
    [planChanges, planChanges.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.execute(sql`delete from member where organization_id = ${orgId}`);
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, ownerId));
  await db.delete(schema.account).where(eq(schema.account.userId, ownerId));
  await db.delete(schema.user).where(eq(schema.user.id, ownerId));
});

test("a seat change cannot be made without asking what it costs", async () => {
  /*
   * The defect, stated: this used to answer `{ ok: true, quantity }` and write
   * the column. Nobody was shown a figure, and on a business collecting mid-
   * period the card was charged for one nobody had seen.
   */
  const blind = await act({ action: "quantity", quantity: 4 });
  expect(blind.status).toBe(400);
  expect((await profileRow()).quantity).toBe(2);
  // The refusal carries the quote, so the screen can show it and come back.
  expect(blind.body.quote).toBeTruthy();
});

test("next period is the default, and the quote says nothing is charged today", async () => {
  const quote = await quoteFor(4);
  expect(quote.when).toBe("next_period");
  expect(quote.totalCents).toBe(0);
  expect(quote.chargeNowCents).toBe(0);
  // What they will pay from the renewal, which is the figure that matters
  // when nothing moves today: four seats at 10.00.
  expect(quote.renewal.quantity).toBe(4);
  expect(quote.renewal.totalCents).toBe(4 * UNIT);

  const before = (await invoicesRaised()).length;
  const done = await act({
    action: "quantity",
    quantity: 4,
    expectTotalCents: quote.totalCents,
  });
  expect(done.status).toBe(200);
  expect((await profileRow()).quantity).toBe(4);
  // The business chose next period, so no invoice and no card.
  expect((await invoicesRaised()).length).toBe(before);
});

test("a business that collects immediately quotes the difference, and charges only that", async () => {
  const policy = await subscriptions.request(
    "http://localhost/api/subscriptions/proration/settings",
    {
      method: "PUT",
      headers: owner,
      body: JSON.stringify({ policy: "immediate" }),
    },
  );
  expect(policy.status).toBe(200);

  // Four seats to six, halfway through the month.
  const quote = await quoteFor(6);
  expect(quote.when).toBe("immediate");
  expect(quote.chargeNowCents).toBeGreaterThan(0);
  expect(quote.creditNowCents).toBe(0);
  expect(quote.totalCents).toBe(quote.chargeNowCents);

  // A figure that has moved since it was shown is refused, not charged.
  const stale = await act({
    action: "quantity",
    quantity: 6,
    expectTotalCents: quote.totalCents + 1,
  });
  expect(stale.status).toBe(409);
  expect((await profileRow()).quantity).toBe(4);

  const before = await invoicesRaised();
  const done = await act({
    action: "quantity",
    quantity: 6,
    expectTotalCents: quote.totalCents,
  });
  expect(done.status).toBe(200);
  expect((await profileRow()).quantity).toBe(6);

  // Exactly one invoice, for exactly the figure the customer was shown.
  const after = await invoicesRaised();
  expect(after.length).toBe(before.length + 1);
  const raised = after.find((i) => !before.some((b) => b.id === i.id));
  expect(raised?.totalCents).toBe(quote.chargeNowCents);
});

test("two clicks on confirm are one charge", async () => {
  const quote = await quoteFor(9);
  expect(quote.chargeNowCents).toBeGreaterThan(0);

  const before = (await invoicesRaised()).length;
  const both = await Promise.all([
    act({
      action: "quantity",
      quantity: 9,
      expectTotalCents: quote.totalCents,
    }),
    act({
      action: "quantity",
      quantity: 9,
      expectTotalCents: quote.totalCents,
    }),
  ]);

  // Whichever of them got there second, the money moved once: the change is
  // claimed in the database under a key derived from the change itself.
  expect((await invoicesRaised()).length).toBe(before + 1);
  expect((await profileRow()).quantity).toBe(9);
  expect(both.some((r) => r.status === 200)).toBe(true);
});
