import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  provideService,
  registerForTest,
  removeService,
  resetRateLimits,
} from "@sentrello/module-sdk";
import shopModule from "./index";
import { shopCustomerSessions, shopCustomers } from "./schema";
import { shopOrderLines, shopOrders } from "./schema-sales";

/**
 * A customer's own account with the shop.
 *
 * Nearly every check here is a refusal, on purpose. Whether somebody can sign in
 * is obvious the first time anybody tries; whether one customer can reach
 * another's subscription is not obvious at all, and is the only thing on these
 * routes that would genuinely hurt somebody.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `accounts-${suffix}@example.test`;
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

/*
 * The instance and the shop's website share a domain, which is the condition
 * for holding a session at all. Both unique per run so a crashed run does not
 * leave behind the shop the next run resolves to.
 */
const INSTANCE = `https://shop-${suffix}.example.test`;
const STOREFRONT = `https://www-${suffix}.example.test`;
/*
 * Set for this suite and put back afterwards.
 *
 * Assigning it at the top of the file changed it for every other test in the
 * process — sixty-five of them failed, none of them about customer accounts.
 * A test that reaches outside its own file is worse than no test: it makes
 * other people's failures look like their own.
 */
const REAL_BASE_URL = process.env.SENTRELLO_BASE_URL;

const app = registerForTest(shopModule);
const site = { origin: STOREFRONT, "content-type": "application/json" };

let orgId: string;
let ownerId: string;
let headers: Headers;

/*
 * The confirmation emails, caught on their way out.
 *
 * The API-key adapter because it posts over `fetch`. Anything else asked of the
 * network is a test that stopped matching, and says so loudly.
 */
const mail: { to: string; html: string }[] = [];
const realFetch = globalThis.fetch;
const MAIL_ENV = ["RESEND_API_KEY", "SMTP_HOST", "EMAIL_FROM"] as const;
const mailEnvWas = Object.fromEntries(
  MAIL_ENV.map((k) => [k, process.env[k]]),
) as Record<(typeof MAIL_ENV)[number], string | undefined>;

function catchMail() {
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Shop <tests@example.test>";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string | string[];
        html?: string;
      };
      mail.push({ to: String(body.to ?? ""), html: body.html ?? "" });
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    throw new Error(`a test asked the real network for ${url}; stub it`);
  }) as unknown as typeof fetch;
}

/** The confirmation link last mailed to this address, as a path. */
function confirmPathFor(email: string): string {
  const sent = mail.filter((m) => m.to.includes(email)).at(-1);
  const found = sent?.html.match(/\/api\/shop\/account\/confirm\/([\w-]+)/);
  if (!found) throw new Error(`no confirmation was mailed to ${email}`);
  return found[0];
}

async function confirm(email: string, password: string) {
  return app.request(`http://localhost${confirmPathFor(email)}`, {
    method: "POST",
    body: new URLSearchParams({ password }),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
}

/** Signing up, and nothing else: an address nobody has proved. */
async function signUpOnly(
  email: string,
  name: string,
  password = "a-long-enough-password",
) {
  const res = await app.request("http://localhost/api/shop/account/sign-up", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ email, password, name }),
  });
  return {
    status: res.status,
    cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
    body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

/** A customer as most tests mean one: signed up, and the inbox has answered. */
async function signUp(
  email: string,
  name: string,
  password = "a-long-enough-password",
) {
  const made = await signUpOnly(email, name, password);
  if (made.status === 201) {
    const done = await confirm(email, password);
    if (done.status !== 200) throw new Error(`confirming said ${done.status}`);
  }
  return made;
}

async function signIn(email: string, password: string) {
  const res = await app.request("http://localhost/api/shop/account/sign-in", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ email, password }),
  });
  return {
    status: res.status,
    cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
    body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  process.env.SENTRELLO_BASE_URL = INSTANCE;
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  const owner = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = owner.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  ownerId = owner.response.user.id;
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Accounts ${suffix}`, slug: `accounts-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  const saved = await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ allowedOrigins: [STOREFRONT], currency: "USD" }),
  });
  if (!saved.ok) throw new Error(`settings did not save: ${saved.status}`);
  catchMail();
  resetRateLimits();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  for (const key of MAIL_ENV) {
    if (mailEnvWas[key] === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = mailEnvWas[key];
  }
  if (REAL_BASE_URL === undefined) {
    process.env.SENTRELLO_BASE_URL = undefined;
  } else {
    process.env.SENTRELLO_BASE_URL = REAL_BASE_URL;
  }
  await db.execute(
    sql`delete from shop.customer_sessions where customer_id in
        (select id from shop.customers where organization_id = ${orgId})`,
  );
  await db.delete(shopCustomers).where(eq(shopCustomers.organizationId, orgId));
  await db
    .delete(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.organizationId, orgId));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));

  // The organization and the owner who made it. A suite that leaves these
  // behind makes the next run's "is the database clean" check fail for
  // somebody else's reasons.
  await db.execute(sql`delete from member where organization_id = ${orgId}`);
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, ownerId));
  await db.delete(schema.account).where(eq(schema.account.userId, ownerId));
  await db.delete(schema.user).where(eq(schema.user.id, ownerId));
});

test("a customer can make an account and come back to it", async () => {
  const made = await signUp(`first-${suffix}@example.com`, "Odette Vandermeer");
  expect(made.status).toBe(201);
  expect(made.cookie).toContain("sentrello_shop_customer=");

  /*
   * The cookie's own settings matter as much as the session behind it.
   * `HttpOnly` so a script cannot read it, and `SameSite=Lax` rather than
   * `None` — the shop's website is on the same site as the instance, so the
   * ordinary setting works and nothing needs relaxing.
   */
  const res = await app.request("http://localhost/api/shop/account/sign-up", {
    method: "POST",
    headers: site,
    body: JSON.stringify({
      email: `cookie-${suffix}@example.com`,
      password: "a-long-enough-password",
    }),
  });
  const raw = res.headers.get("set-cookie") ?? "";
  expect(raw).toContain("HttpOnly");
  expect(raw).toContain("SameSite=Lax");
  expect(raw).not.toContain("SameSite=None");

  // And the account is a person in the CRM, not a second list of people.
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `first-${suffix}@example.com`),
      ),
    );
  expect(contact?.name).toBe("Odette Vandermeer");

  const back = await signIn(
    `first-${suffix}@example.com`,
    "a-long-enough-password",
  );
  expect(back.status).toBe(200);
});

/**
 * No mail, no sign-up.
 *
 * The account becomes the customer's only through the link in its email, so a
 * shop that cannot send one used to make accounts nobody could ever confirm.
 * Refused before anything is written, and said up front on the account
 * endpoint so a storefront can leave the form out.
 */
test("a shop with no mail refuses sign-up and says so up front", async () => {
  resetRateLimits();
  const key = process.env.RESEND_API_KEY;
  Reflect.deleteProperty(process.env, "RESEND_API_KEY");
  try {
    const email = `no-mail-${suffix}@example.com`;
    const made = await signUpOnly(email, "Nobody Mailed");
    expect(made.status).toBe(503);
    expect(made.body.error).toBe(
      "this shop can't send email yet, so accounts can't be made",
    );
    expect(made.cookie).toBe("");
    const rows = await db
      .select({ id: shopCustomers.id })
      .from(shopCustomers)
      .where(
        and(
          eq(shopCustomers.organizationId, orgId),
          eq(shopCustomers.email, email),
        ),
      );
    expect(rows).toHaveLength(0);

    const asked = await app.request("http://localhost/api/shop/account", {
      headers: { origin: STOREFRONT },
    });
    expect(((await asked.json()) as { signUpOpen: boolean }).signUpOpen).toBe(
      false,
    );
  } finally {
    process.env.RESEND_API_KEY = key;
  }
  const asked = await app.request("http://localhost/api/shop/account", {
    headers: { origin: STOREFRONT },
  });
  expect(((await asked.json()) as { signUpOpen: boolean }).signUpOpen).toBe(
    true,
  );
});

test("a wrong password and an unknown address are the same answer", async () => {
  resetRateLimits();
  const wrong = await signIn(`first-${suffix}@example.com`, "not-the-password");
  const nobody = await signIn(
    `nobody-${suffix}@example.com`,
    "not-the-password",
  );

  expect(wrong.status).toBe(401);
  expect(nobody.status).toBe(401);
  // Word for word. A different message is an oracle for which addresses have
  // accounts with this shop.
  expect(wrong.body.error).toBe(nobody.body.error);
});

test("a password too short to be one is refused", async () => {
  resetRateLimits();
  const made = await signUpOnly(
    `short-${suffix}@example.com`,
    "Short",
    "hunter2",
  );
  expect(made.status).toBe(400);
});

/**
 * Signing up is limited, and shares its counter with signing in.
 *
 * Sign-in was limited and this one, the route beside it, was not — so the
 * cheaper thing to abuse was the one that writes. Every unauthenticated POST
 * cost a password hash, a customer row and a CRM contact, and the contact is
 * the part that matters: a shop's contact list is what its owner reads every
 * morning.
 *
 * One counter for both, so a burst cannot move from one door to the other.
 */
test("a burst of sign-ups is refused, and writes no contacts", async () => {
  resetRateLimits();
  const before = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));

  const codes: number[] = [];
  for (let i = 0; i < 8; i++) {
    const made = await signUpOnly(
      `burst-${i}-${suffix}@example.com`,
      `Burst ${i}`,
    );
    codes.push(made.status);
  }
  expect(codes.filter((code) => code === 201)).toHaveLength(5);
  expect(codes.filter((code) => code === 429)).toHaveLength(3);

  const after = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  // None at all now: a contact is made when the inbox answers, not before.
  expect(after.length - before.length).toBe(0);

  // And the counter is shared, so the next door is shut too.
  const signedIn = await signIn(
    `burst-0-${suffix}@example.com`,
    "a-long-enough-password",
  );
  expect(signedIn.status).toBe(429);
  resetRateLimits();
});

test("a website the shop has not listed gets nothing at all", async () => {
  resetRateLimits();
  const res = await app.request("http://localhost/api/shop/account/sign-in", {
    method: "POST",
    headers: {
      origin: "https://somebody-else.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email: `first-${suffix}@example.com`,
      password: "a-long-enough-password",
    }),
  });
  // Not "wrong password" — nothing, because that website is not part of this
  // shop and has no business asking.
  expect([403, 404]).toContain(res.status);
});

/**
 * The one that matters.
 *
 * Two customers of the same shop, one subscription each. Neither may see or
 * touch the other's — and the check is in the query that finds the row, not a
 * comparison afterwards that an early return could skip.
 */
test("one customer cannot reach another's subscription", async () => {
  resetRateLimits();
  const a = await signUp(`alice-${suffix}@example.com`, "Alice");
  resetRateLimits();
  const b = await signUp(`bob-${suffix}@example.com`, "Bob");
  expect(a.status).toBe(201);
  expect(b.status).toBe(201);

  const contactIdFor = async (email: string) => {
    const [row] = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          eq(schema.contacts.email, email),
        ),
      );
    return row?.id as string;
  };

  const [bobsSubscription] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId: await contactIdFor(`bob-${suffix}@example.com`),
      kind: "subscription",
      name: "Wash Club Unlimited",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(Date.now() + 14 * 24 * 3600_000),
      quantity: 1,
      unitPriceCents: 3900,
      status: "active",
    })
    .returning();
  if (!bobsSubscription) throw new Error("no subscription");

  // Bob sees his own.
  const his = await app.request(
    "http://localhost/api/shop/account/subscriptions",
    { headers: { origin: STOREFRONT, cookie: b.cookie } },
  );
  expect(his.status).toBe(200);
  expect(
    ((await his.json()) as { subscriptions: unknown[] }).subscriptions,
  ).toHaveLength(1);

  // Alice does not.
  const hers = await app.request(
    "http://localhost/api/shop/account/subscriptions",
    { headers: { origin: STOREFRONT, cookie: a.cookie } },
  );
  expect(
    ((await hers.json()) as { subscriptions: unknown[] }).subscriptions,
  ).toHaveLength(0);

  // And she cannot cancel it by naming it, which is the whole point.
  const attempt = await app.request(
    `http://localhost/api/shop/account/subscriptions/${bobsSubscription.id}`,
    {
      method: "POST",
      headers: {
        origin: STOREFRONT,
        cookie: a.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "cancel" }),
    },
  );
  expect(attempt.status).toBe(404);

  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, bobsSubscription.id));
  expect(after?.status).toBe("active");
  expect(after?.cancelledAt).toBeNull();

  // Bob can, and it ends when the period he has paid for does — not today.
  const mine = await app.request(
    `http://localhost/api/shop/account/subscriptions/${bobsSubscription.id}`,
    {
      method: "POST",
      headers: {
        origin: STOREFRONT,
        cookie: b.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "cancel" }),
    },
  );
  expect(mine.status).toBe(200);
  const [ended] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, bobsSubscription.id));
  expect(ended?.cancelledAt).not.toBeNull();
  expect(ended?.cancelAt?.getTime()).toBe(bobsSubscription.nextRunAt.getTime());
});

/**
 * "Everything else you have with us" — the one thing this JSON API cannot
 * afford to send as a broken link, since it has no page of its own to fail
 * gracefully in.
 */
test("who-am-I carries the unified account link once the customer is a contact", async () => {
  resetRateLimits();
  const made = await signUp(`acct-link-${suffix}@example.com`, "Acacia");
  expect(made.status).toBe(201);

  const res = await app.request("http://localhost/api/shop/account", {
    headers: { origin: STOREFRONT, cookie: made.cookie },
  });
  const body = (await res.json()) as {
    customer: { email: string; accountUrl: string | null };
  };

  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `acct-link-${suffix}@example.com`),
      ),
    );
  expect(contact?.portalToken).toBeTruthy();
  expect(body.customer.accountUrl).toBe(
    `${INSTANCE}/account/${contact?.portalToken}`,
  );
});

/** Signing out withdraws the session rather than asking the browser nicely. */
test("signing out makes the cookie worthless", async () => {
  resetRateLimits();
  const made = await signUp(`bye-${suffix}@example.com`, "Leaving");
  expect(made.status).toBe(201);

  const before = await app.request("http://localhost/api/shop/account", {
    headers: { origin: STOREFRONT, cookie: made.cookie },
  });
  expect(
    ((await before.json()) as { customer: unknown }).customer,
  ).not.toBeNull();

  await app.request("http://localhost/api/shop/account/sign-out", {
    method: "POST",
    headers: { origin: STOREFRONT, cookie: made.cookie },
  });

  // The same cookie, now good for nothing: the row it named is gone.
  const after = await app.request("http://localhost/api/shop/account", {
    headers: { origin: STOREFRONT, cookie: made.cookie },
  });
  expect(((await after.json()) as { customer: unknown }).customer).toBeNull();

  const left = await db
    .select()
    .from(shopCustomerSessions)
    .where(eq(shopCustomerSessions.tokenHash, made.cookie.split("=")[1] ?? ""));
  expect(left).toHaveLength(0);
});

/**
 * Restarting a paused subscription lands where the scheduler would have put it.
 *
 * The first version of this added months whatever the interval was, so a weekly
 * subscription jumped a month and a yearly one moved by a twelfth of a year.
 * Nobody would have noticed until a customer was charged on a day they did not
 * expect — which is exactly the sort of thing a person queries with their bank
 * rather than with the shop.
 */
test("a paused weekly subscription restarts a week out, not a month", async () => {
  resetRateLimits();
  const who = await signUp(`weekly-${suffix}@example.com`, "Weekly");
  expect(who.status).toBe(201);

  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `weekly-${suffix}@example.com`),
      ),
    );

  // Paused a long time ago, so restarting has to step forward more than once.
  const longAgo = new Date(Date.now() - 40 * 24 * 3600_000);
  const [paused] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId: contact?.id as string,
      kind: "subscription",
      name: "A weekly thing",
      interval: "weekly",
      intervalCount: 1,
      nextRunAt: longAgo,
      quantity: 1,
      unitPriceCents: 500,
      status: "paused",
      active: false,
    })
    .returning();
  if (!paused) throw new Error("no subscription");

  const res = await app.request(
    `http://localhost/api/shop/account/subscriptions/${paused.id}`,
    {
      method: "POST",
      headers: {
        origin: STOREFRONT,
        cookie: who.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "resume" }),
    },
  );
  expect(res.status).toBe(200);

  const [after] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, paused.id));

  const daysOut =
    ((after?.nextRunAt.getTime() ?? 0) - Date.now()) / (24 * 3600_000);
  // Within the week, not within the month. Adding months would put this
  // somewhere between 20 and 50 days away.
  expect(daysOut).toBeGreaterThan(0);
  expect(daysOut).toBeLessThanOrEqual(7);
});

/**
 * Restarting inside a trial restarts the trial.
 *
 * The account page set "active" whatever the dates said, where the portal
 * link asks whether the trial is still running — so the same restart from
 * two doors gave two answers, and from this one the run billed days the
 * trial still covered.
 */
test("a subscription resumed inside its trial is trialing again", async () => {
  resetRateLimits();
  const who = await signUp(`trial-resume-${suffix}@example.com`, "Trial");
  expect(who.status).toBe(201);
  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.email, `trial-resume-${suffix}@example.com`),
      ),
    );
  const [paused] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId: contact?.id as string,
      kind: "subscription",
      name: "On trial",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(Date.now() + 10 * 24 * 3600_000),
      trialEndsAt: new Date(Date.now() + 10 * 24 * 3600_000),
      quantity: 1,
      unitPriceCents: 1_000,
      status: "paused",
      active: false,
    })
    .returning();
  if (!paused) throw new Error("no subscription");

  const res = await app.request(
    `http://localhost/api/shop/account/subscriptions/${paused.id}`,
    {
      method: "POST",
      headers: {
        origin: STOREFRONT,
        cookie: who.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "resume" }),
    },
  );
  expect(res.status).toBe(200);
  const [after] = await db
    .select({ status: schema.recurringProfiles.status })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, paused.id));
  expect(after?.status).toBe("trialing");
});

/**
 * Pausing from the shop's account page obeys the business's own setting.
 *
 * The portal link and the business's screen both asked whether pausing was
 * allowed; this door did not, so a business that never allowed it found a
 * subscriber paused — paying nothing and keeping everything — anyway.
 */
test("a business that does not allow pausing is not paused from the account page", async () => {
  resetRateLimits();
  const was = removeService("subscriptions");
  try {
    provideService("subscriptions", {
      pausingAllowed: async () => false,
    });
    const who = await signUp(`no-pause-${suffix}@example.com`, "No Pause");
    expect(who.status).toBe(201);
    const [contact] = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          eq(schema.contacts.email, `no-pause-${suffix}@example.com`),
        ),
      );
    const [profile] = await db
      .insert(schema.recurringProfiles)
      .values({
        organizationId: orgId,
        contactId: contact?.id as string,
        kind: "subscription",
        name: "Not pausable",
        interval: "monthly",
        intervalCount: 1,
        nextRunAt: new Date(Date.now() + 14 * 24 * 3600_000),
        quantity: 1,
        unitPriceCents: 1_000,
        status: "active",
        active: true,
      })
      .returning();
    if (!profile) throw new Error("no subscription");

    const res = await app.request(
      `http://localhost/api/shop/account/subscriptions/${profile.id}`,
      {
        method: "POST",
        headers: {
          origin: STOREFRONT,
          cookie: who.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "pause" }),
      },
    );
    expect(res.status).toBe(409);

    const [after] = await db
      .select({
        status: schema.recurringProfiles.status,
        active: schema.recurringProfiles.active,
      })
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    expect(after).toEqual({ status: "active", active: true });
  } finally {
    removeService("subscriptions");
    if (was !== undefined) provideService("subscriptions", was);
  }
});

/*
 * Parked is not pausable from this door either.
 *
 * A subscription dunning parked as unpaid came back on by pause then resume,
 * the debt still owed.
 */
test("a subscription parked unpaid is not paused from the account page", async () => {
  resetRateLimits();
  const was = removeService("subscriptions");
  try {
    provideService("subscriptions", { pausingAllowed: async () => true });
    const who = await signUp(`parked-${suffix}@example.com`, "Parked");
    expect(who.status).toBe(201);
    const [contact] = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          eq(schema.contacts.email, `parked-${suffix}@example.com`),
        ),
      );
    const [profile] = await db
      .insert(schema.recurringProfiles)
      .values({
        organizationId: orgId,
        contactId: contact?.id as string,
        kind: "subscription",
        name: "Parked",
        interval: "monthly",
        intervalCount: 1,
        nextRunAt: new Date(Date.now() + 14 * 24 * 3600_000),
        quantity: 1,
        unitPriceCents: 1_000,
        status: "unpaid",
        active: false,
      })
      .returning();
    if (!profile) throw new Error("no subscription");

    const res = await app.request(
      `http://localhost/api/shop/account/subscriptions/${profile.id}`,
      {
        method: "POST",
        headers: {
          origin: STOREFRONT,
          cookie: who.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "pause" }),
      },
    );
    expect(res.status, "a parked subscription was paused").toBe(409);
    const [after] = await db
      .select({ status: schema.recurringProfiles.status })
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    expect(after?.status).toBe("unpaid");
  } finally {
    removeService("subscriptions");
    if (was !== undefined) provideService("subscriptions", was);
  }
});

/**
 * The lines were fetched for the newest order and filtered for all of them.
 *
 * One query, keyed on `mine[0]`, and then `lines.filter(l => l.orderId ===
 * o.id)` against every order in the list — so the most recent order showed
 * what was in it and every older one came back with an empty basket. A
 * customer's own order history said they had bought nothing.
 */
test("every order in the history says what was in it, not just the newest", async () => {
  const who = `history-${suffix}@example.com`;
  const made = await signUp(who, "Ines Barczak");
  expect(made.status).toBe(201);

  const placed: string[] = [];
  for (const [n, what] of [
    ["1", "An older thing"],
    ["2", "A newer thing"],
  ] as const) {
    const [order] = await db
      .insert(shopOrders)
      .values({
        organizationId: orgId,
        number: `H-${suffix}-${n}`,
        token: crypto.randomUUID().replace(/-/g, ""),
        status: "paid",
        email: who,
        currency: "USD",
        subtotalCents: 1000,
        totalCents: 1000,
        placedAt: new Date(Date.now() - Number(n) * 1000),
      })
      .returning();
    if (!order) throw new Error("could not write a test order");
    placed.push(order.id);
    await db.insert(shopOrderLines).values({
      orderId: order.id,
      name: what,
      quantity: 1,
      unitPriceCents: 1000,
    });
  }

  const res = await app.request("http://localhost/api/shop/account/orders", {
    headers: { ...site, cookie: made.cookie },
  });
  const { orders } = (await res.json()) as {
    orders: { number: string; lines: { name: string }[] }[];
  };
  const mine = orders.filter((o) => o.number.startsWith(`H-${suffix}`));
  expect(mine).toHaveLength(2);
  for (const order of mine) expect(order.lines).toHaveLength(1);

  for (const id of placed) {
    await db.delete(shopOrderLines).where(eq(shopOrderLines.orderId, id));
    await db.delete(shopOrders).where(eq(shopOrders.id, id));
  }
});

/**
 * A seat change on a shop with no Subscriptions module behind it.
 *
 * The path taken by every business that sells a recurring thing through the
 * Shop and has not bought Subscriptions — and the one branch of this route that
 * `test/subscription-seats.test.ts` cannot reach, because that file registers
 * both modules and `moduleService` is a registry shared by the whole process.
 * So it has to be asserted here, in a file where only the Shop exists.
 *
 * Two answers, and the honest thing about both is what they do *not* promise.
 * A quote with nothing to quote it against returns null rather than inventing a
 * figure: there is no proration policy, no card on file and nothing that could
 * collect, so any number here would be a guess presented as a price. And the
 * change itself lands on the next invoice, which is what the platform's own
 * default says happens anyway — the customer sees the figure on that invoice
 * before paying it, which is the guarantee the quote exists to keep.
 */
test("without Subscriptions, a seat change quotes nothing and bills next time", async () => {
  resetRateLimits();
  /*
   * The host taken out for the length of this test, and put back.
   *
   * `moduleService` is one registry for the whole process, so
   * `test/subscription-seats.test.ts` registering Subscriptions makes this
   * branch unreachable everywhere else in the run — this test passed on its own
   * and took the other path in a full suite, which is the worst of both.
   */
  const was = removeService("subscriptions");
  // Restored in a `finally`: an assertion that fails here would otherwise
  // leave the registry short for every test file after this one.
  try {
    const who = await signUp(
      `seats-alone-${suffix}@example.com`,
      "Seats Alone",
    );
    expect(who.status).toBe(201);

    const [contact] = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, orgId),
          eq(schema.contacts.email, `seats-alone-${suffix}@example.com`),
        ),
      );

    const [profile] = await db
      .insert(schema.recurringProfiles)
      .values({
        organizationId: orgId,
        contactId: contact?.id as string,
        kind: "subscription",
        name: "Two seats",
        interval: "monthly",
        intervalCount: 1,
        nextRunAt: new Date(Date.now() + 14 * 24 * 3600_000),
        quantity: 2,
        unitPriceCents: 1_000,
        status: "active",
        active: true,
      })
      .returning();
    if (!profile) throw new Error("no subscription");

    const act = (body: Record<string, unknown>) =>
      app.request(
        `http://localhost/api/shop/account/subscriptions/${profile.id}`,
        {
          method: "POST",
          headers: {
            origin: STOREFRONT,
            cookie: who.cookie,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );

    const quoted = await act({ action: "quote", quantity: 5 });
    expect(quoted.status).toBe(200);
    expect(await quoted.json()).toEqual({ quote: null });

    const changed = await act({ action: "quantity", quantity: 5 });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ ok: true, quantity: 5 });

    const [after] = await db
      .select({
        quantity: schema.recurringProfiles.quantity,
        nextRunAt: schema.recurringProfiles.nextRunAt,
      })
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, profile.id));
    expect(after?.quantity).toBe(5);
    // And nothing was brought forward: the change is billed on the date that was
    // already coming, not by charging somebody today.
    expect(after?.nextRunAt.getTime()).toBe(profile.nextRunAt.getTime());

    // A count nobody could mean is still refused, with or without the module
    // that prices it.
    expect((await act({ action: "quantity", quantity: 0 })).status).toBe(400);
    expect((await act({ action: "quantity", quantity: 400 })).status).toBe(400);
  } finally {
    if (was !== undefined) provideService("subscriptions", was);
  }
});

/**
 * Somebody else's address, typed into the sign-up form.
 *
 * Before 10 October 2026 that was enough: the account was tied at once to the
 * CRM contact with that address, so a stranger read the customer's orders,
 * could cancel their subscription and was handed their `/account/` page — every
 * invoice and booking the business held for them.
 */
test("an account made with somebody else's address reaches none of their things", async () => {
  resetRateLimits();
  const victim = `victim-${suffix}@example.com`;
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Vera", email: victim })
    .returning();
  if (!contact) throw new Error("no contact");
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId: contact.id,
      kind: "subscription",
      name: "Vera's box",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(Date.now() + 14 * 24 * 3600_000),
      quantity: 1,
      unitPriceCents: 2500,
      status: "active",
    })
    .returning();
  if (!profile) throw new Error("no subscription");
  const [order] = await db
    .insert(shopOrders)
    .values({
      organizationId: orgId,
      number: `V-${suffix}`,
      token: crypto.randomUUID().replace(/-/g, ""),
      status: "paid",
      email: victim,
      currency: "USD",
      subtotalCents: 1000,
      totalCents: 1000,
    })
    .returning();
  if (!order) throw new Error("no order");

  const stranger = await signUpOnly(
    victim,
    "Not Vera",
    "the-strangers-password",
  );
  expect(stranger.status).toBe(201);
  const as = { origin: STOREFRONT, cookie: stranger.cookie };

  const orders = await app.request("http://localhost/api/shop/account/orders", {
    headers: as,
  });
  expect(((await orders.json()) as { orders: unknown[] }).orders).toHaveLength(
    0,
  );
  const subs = await app.request(
    "http://localhost/api/shop/account/subscriptions",
    { headers: as },
  );
  expect(
    ((await subs.json()) as { subscriptions: unknown[] }).subscriptions,
  ).toHaveLength(0);
  const me = await app.request("http://localhost/api/shop/account", {
    headers: as,
  });
  const who = (await me.json()) as {
    customer: { accountUrl: string | null; confirmed: boolean };
  };
  expect(who.customer.accountUrl).toBeNull();
  expect(who.customer.confirmed).toBe(false);

  const cancel = await app.request(
    `http://localhost/api/shop/account/subscriptions/${profile.id}`,
    {
      method: "POST",
      headers: { ...as, "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    },
  );
  expect(cancel.status).toBe(401);
  const [still] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, profile.id));
  expect(still?.cancelledAt).toBeNull();

  // And the contact is not theirs, and has not been renamed.
  const [row] = await db
    .select()
    .from(shopCustomers)
    .where(
      and(
        eq(shopCustomers.organizationId, orgId),
        eq(shopCustomers.email, victim),
      ),
    );
  expect(row?.contactId).toBeNull();

  await db.delete(shopOrders).where(eq(shopOrders.id, order.id));
});

/**
 * The link reaches the real owner's inbox — who never signed up. Pressing it
 * must not finish the stranger's account for them, and opening it must not
 * do anything at all, because mail scanners open every link.
 */
test("a confirmation link alone does not hand the account over", async () => {
  resetRateLimits();
  const owner = `inbox-${suffix}@example.com`;
  const stranger = await signUpOnly(
    owner,
    "Stranger",
    "the-strangers-password",
  );
  expect(stranger.status).toBe(201);

  const opened = await app.request(`http://localhost${confirmPathFor(owner)}`);
  expect(opened.status).toBe(200);
  expect(opened.headers.get("cache-control")).toContain("no-store");
  expect(opened.headers.get("referrer-policy")).toBe("no-referrer");

  const guessed = await confirm(owner, "whatever-the-owner-tries");
  expect(guessed.status).toBe(401);

  const [row] = await db
    .select()
    .from(shopCustomers)
    .where(
      and(
        eq(shopCustomers.organizationId, orgId),
        eq(shopCustomers.email, owner),
      ),
    );
  expect(row?.emailConfirmedAt).toBeNull();
  expect(row?.contactId).toBeNull();
});

/**
 * Signing up first is not a way to keep somebody out of their own shop. An
 * unconfirmed account holds nothing, so the owner's sign-up takes it over and
 * the squatter's session goes with it.
 */
test("an unconfirmed account does not lock the owner out of their address", async () => {
  resetRateLimits();
  const address = `squat-${suffix}@example.com`;
  const squatter = await signUpOnly(address, "Squatter", "the-squatters-pass");
  expect(squatter.status).toBe(201);

  const owner = await signUp(address, "Owner", "the-owners-own-password");
  expect(owner.status).toBe(201);

  const old = await app.request("http://localhost/api/shop/account", {
    headers: { origin: STOREFRONT, cookie: squatter.cookie },
  });
  expect(((await old.json()) as { customer: unknown }).customer).toBeNull();

  resetRateLimits();
  expect((await signIn(address, "the-squatters-pass")).status).toBe(401);
  expect((await signIn(address, "the-owners-own-password")).status).toBe(200);

  // And now it is somebody's, a second sign-up is refused as before.
  resetRateLimits();
  expect(
    (await signUpOnly(address, "Again", "another-long-password")).status,
  ).toBe(409);
});
