import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import subscriptions from "./index";
import { planChanges, subscriptionSettings } from "./schema";

/**
 * What a subscription business actually does to a subscription.
 *
 * These tests came with the code when it moved out of Invoicing and into a
 * plugin of its own. They are unchanged in substance on purpose: the move was
 * about who pays for the screens, not about what a pause or a cancellation
 * means, and a rewritten test proves the rewrite rather than the behaviour.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(subscriptions);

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
    email: `subs-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Subs ${suffix}`, slug: `subs-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  /*
   * Pausing is off unless a business turns it on, and these tests are about
   * what pausing does rather than about the switch. Turned on here so a
   * refusal in one of them means the pause itself broke.
   */
  await db
    .insert(subscriptionSettings)
    .values({
      organizationId: orgId,
      prorationPolicy: "next_period",
      allowPause: true,
    })
    .onConflictDoUpdate({
      target: subscriptionSettings.organizationId,
      set: { allowPause: true },
    });

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "Acme Ltd", email: "ap@acme.test" })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
  for (const [table, column] of [
    [planChanges, planChanges.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.invoices, schema.invoices.organizationId],
    [schema.recurringProfiles, schema.recurringProfiles.organizationId],
    [schema.billableItems, schema.billableItems.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  // The organization too. One left behind makes the next run of the platform's
  // bootstrap tests fail with a 409 that has nothing to do with the change in
  // front of whoever is reading it.
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

async function makePlan(priceCents = 3_900) {
  const res = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Pro ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: priceCents,
      billingInterval: "monthly",
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { plan: { id: string } }).plan;
}

async function makeSubscription(body: Record<string, unknown> = {}) {
  const plan = await makePlan();
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id, ...body }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: Record<string, unknown>;
  };
  return { plan, subscription };
}

test("a plan is a catalogue item with a period on it", async () => {
  const plan = await makePlan(4_900);
  const listed = await app.request("http://localhost/api/subscriptions/plans", {
    headers,
  });
  const { plans } = (await listed.json()) as {
    plans: { id: string; billingInterval: string; unitPriceCents: number }[];
  };
  const mine = plans.find((p) => p.id === plan.id);
  expect(mine?.billingInterval).toBe("monthly");
  expect(mine?.unitPriceCents).toBe(4_900);

  // and it is an ordinary item, so it can go on an invoice like anything else
  const [row] = await db
    .select()
    .from(schema.billableItems)
    .where(eq(schema.billableItems.id, plan.id));
  expect(row?.organizationId).toBe(orgId);
});

test("subscribing copies the plan's price, so a later rise does not follow", async () => {
  const { plan, subscription } = await makeSubscription();
  expect(subscription.unitPriceCents).toBe(3_900);
  expect(subscription.status).toBe("active");
  expect(subscription.kind).toBe("subscription");

  await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({ itemId: plan.id, billingInterval: "yearly" }),
  });

  const listed = await app.request("http://localhost/api/subscriptions", {
    headers,
  });
  const { subscriptions: rows } = (await listed.json()) as {
    subscriptions: { id: string; unitPriceCents: number; interval: string }[];
  };
  const mine = rows.find((s) => s.id === subscription.id);
  expect(mine?.unitPriceCents).toBe(3_900);
  expect(mine?.interval).toBe("monthly");
});

test("the plan's tax is copied in millionths, exact to Quebec's QST", async () => {
  // 9.975% — the rate the finer unit exists for; no whole number of basis
  // points can say it. The deprecated column keeps the nearest one.
  const [qst] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `QST ${suffix}`,
      ratePpm: 99_750,
      rateBp: 998,
      appliesTo: "sales",
    })
    .returning();
  if (!qst) throw new Error("could not create tax definition");

  const plan = await makePlan();
  await db
    .update(schema.billableItems)
    .set({ taxDefinitionId: qst.id })
    .where(eq(schema.billableItems.id, plan.id));

  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: { id: string };
  };

  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id));
  expect(row?.taxRatePpm).toBe(99_750);
  expect(row?.taxRateBp).toBe(998);

  await db
    .delete(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.id, qst.id));
});

test("a trial starts the billing on the day it ends", async () => {
  const inTenDays = new Date(Date.now() + 10 * 86_400_000);
  const { subscription } = await makeSubscription({
    trialEndsAt: inTenDays.toISOString(),
  });
  expect(subscription.status).toBe("trialing");
  expect(String(subscription.nextRunAt).slice(0, 10)).toBe(
    inTenDays.toISOString().slice(0, 10),
  );
});

test("a start or a trial's end that cannot be read is refused", async () => {
  const plan = await makePlan();
  for (const body of [
    { startsOn: ["500"] },
    { startsOn: {} },
    { trialEndsAt: ["500"] },
    { trialEndsAt: "next month" },
  ]) {
    const res = await app.request("http://localhost/api/subscriptions", {
      method: "POST",
      headers,
      body: JSON.stringify({ contactId, planItemId: plan.id, ...body }),
    });
    expect(res.status).toBe(400);
  }
});

/**
 * Cancelling keeps what has been paid for.
 *
 * The default is the end of the period, and the row says so with a date rather
 * than a flag — the screen has to be able to show "billing stops on the 14th"
 * and to take it back before then.
 */
test("cancelling ends at the period, and can be taken back", async () => {
  const { subscription } = await makeSubscription();

  const cancelled = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "cancel" }) },
  );
  expect(cancelled.status).toBe(200);
  const after = (await cancelled.json()) as {
    subscription: { cancelAt: string | null; status: string; active: boolean };
  };
  expect(after.subscription.cancelAt).toBeTruthy();
  expect(after.subscription.status).toBe("active");
  expect(after.subscription.active).toBe(true);

  const kept = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "uncancel" }) },
  );
  const back = (await kept.json()) as {
    subscription: { cancelAt: string | null; status: string };
  };
  expect(back.subscription.cancelAt).toBeNull();
  expect(back.subscription.status).toBe("active");
});

test("cancelling at the period leaves a trial a trial, and a pause paused", async () => {
  const cancel = (id: string) =>
    app.request(`http://localhost/api/subscriptions/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "cancel" }),
    });
  type Row = { subscription: { status: string; active: boolean } };

  const trial = await makeSubscription({
    trialEndsAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
  });
  const onTrial = (await (
    await cancel(String(trial.subscription.id))
  ).json()) as Row;
  expect(onTrial.subscription.status).toBe("trialing");

  const paused = await makeSubscription();
  await app.request(
    `http://localhost/api/subscriptions/${String(paused.subscription.id)}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "pause" }) },
  );
  const stillPaused = (await (
    await cancel(String(paused.subscription.id))
  ).json()) as Row;
  // "active" here restarted the billing of a subscription nobody had resumed.
  expect(stillPaused.subscription.status).toBe("paused");
  expect(stillPaused.subscription.active).toBe(false);
});

test("cancelling immediately stops it there and then", async () => {
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "cancel", immediately: true }),
    },
  );
  const body = (await res.json()) as {
    subscription: { status: string; active: boolean };
  };
  expect(body.subscription.status).toBe("cancelled");
  expect(body.subscription.active).toBe(false);
});

/**
 * Resuming picks up from today.
 *
 * A subscription paused for three months would otherwise raise three invoices
 * the moment it came back, for periods in which the customer had nothing.
 */
test("resuming does not bill for the pause", async () => {
  const { subscription } = await makeSubscription({
    startsOn: new Date(Date.now() - 90 * 86_400_000).toISOString(),
  });

  await app.request(`http://localhost/api/subscriptions/${subscription.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ action: "pause" }),
  });
  const resumed = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "resume" }) },
  );
  const body = (await resumed.json()) as {
    subscription: { status: string; nextRunAt: string };
  };
  expect(body.subscription.status).toBe("active");
  expect(new Date(body.subscription.nextRunAt).getTime()).toBeGreaterThan(
    Date.now() - 60_000,
  );
});

/**
 * Taking back a cancellation that already stopped it picks up from today too.
 *
 * Cancelled there and then, the schedule stays where it stopped. Taken back
 * three months later it came back active with that date, and the nightly run
 * billed one period after another for the months it had been off.
 */
test("taking back a cancellation does not bill for the time it was off", async () => {
  const { subscription } = await makeSubscription({
    startsOn: new Date(Date.now() - 90 * 86_400_000).toISOString(),
  });
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/subscriptions/${subscription.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  await patch({ action: "cancel", immediately: true });
  const back = await patch({ action: "uncancel" });
  expect(back.status).toBe(200);
  const body = (await back.json()) as {
    subscription: { status: string; active: boolean; nextRunAt: string };
  };
  expect(body.subscription.status).toBe("active");
  expect(body.subscription.active).toBe(true);
  expect(new Date(body.subscription.nextRunAt).getTime()).toBeGreaterThan(
    Date.now() - 60_000,
  );
});

test("another business's subscription cannot be touched", async () => {
  // Real, and removed below: a row cannot belong to an organization that
  // does not exist, and what this proves is that it belongs to somebody
  // else.
  const theirs = await makeOrganization(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [row] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: theirs,
      kind: "subscription",
      contactId,
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(),
      unitPriceCents: 1_000,
    })
    .returning();

  const res = await app.request(
    `http://localhost/api/subscriptions/${row?.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "pause" }) },
  );
  expect(res.status).toBe(404);

  await db
    .delete(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.organizationId, theirs));

  await dropOrganization(theirs);
});

test("what the business is owed each month adds up across intervals", async () => {
  const yearly = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Yearly ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: 12_000,
      billingInterval: "yearly",
    }),
  });
  const { plan } = (await yearly.json()) as { plan: { id: string } };
  await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id }),
  });

  const listed = await app.request("http://localhost/api/subscriptions", {
    headers,
  });
  const { monthlyRecurringCents } = (await listed.json()) as {
    monthlyRecurringCents: number;
  };
  // a 120.00 yearly plan is 10.00 a month, whatever else is on the list
  expect(monthlyRecurringCents).toBeGreaterThanOrEqual(1_000);
});

/**
 * A subscription billed in euros counts in the business's own money.
 *
 * The figure summed each plan's cents in whatever it was billed in, so €10.00
 * a month was added to the dollars as $10.00.
 */
test("what is owed each month counts a euro plan in the business's money", async () => {
  const mrr = async () =>
    (
      (await (
        await app.request("http://localhost/api/subscriptions", { headers })
      ).json()) as { monthlyRecurringCents: number }
    ).monthlyRecurringCents;
  const before = await mrr();
  await db.insert(schema.exchangeRates).values({
    organizationId: orgId,
    code: "EUR",
    rateMicro: 1_500_000,
    asOf: new Date(Date.now() - 86_400_000),
  });
  const [row] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      kind: "subscription",
      contactId,
      currency: "EUR",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(),
      unitPriceCents: 1_000,
    })
    .returning();
  try {
    expect((await mrr()) - before).toBe(1_500);
  } finally {
    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, row?.id ?? ""));
    await db
      .delete(schema.exchangeRates)
      .where(eq(schema.exchangeRates.organizationId, orgId));
  }
});

/**
 * The screens go when the module does; the subscriptions do not.
 *
 * A business that stops paying for this keeps every subscription it sold —
 * the profiles are the platform's own rows and the scheduler goes on billing
 * them. What it loses is the place to change one, which it manages as a
 * recurring invoice instead.
 *
 * What can be asserted here is the door: one entry, at the top level rather
 * than inside Shop's pages, because this is a module of its own and the
 * businesses it is most for do not sell online at all. Behind a permission of
 * its own, so a shop assistant does not get the membership list with it.
 */
/**
 * One entry on the rail, six pages under it.
 *
 * It was one page with four tabs, and the sidebar said so: four views
 * sharing a URL, none of them linkable. James, 2026-09-20 — subscribers,
 * plans, payment trouble and trends belong in the sidebar, and Settings
 * joined them because the module's own settings were buried inside the tabs
 * that used them. "Tonight's billing" joined on 4 October, when the decision
 * the nightly job makes became a function something other than the job could
 * ask.
 *
 * Every page hangs off `subscriptions` and none off another page: a page
 * whose parent is a page is a level below anything the panel draws, which is
 * how eleven screens once vanished from a menu.
 *
 * The order is asserted, not just the set: Settings is last everywhere in this
 * product, and the operational page belongs above the catalogue it reads.
 */
test("one entry on the rail, and six pages under it", () => {
  const nav: { id: string; parent?: string; requires?: unknown }[] = [];
  registerForTest(subscriptions, undefined, () => true, {
    registerNav: (item) => nav.push(item),
  });

  expect(nav.map((item) => item.id)).toEqual([
    "subscriptions",
    "subscriptions-list",
    "subscriptions-tonight",
    "subscriptions-plans",
    "subscriptions-dunning",
    "subscriptions-trends",
    "subscriptions-settings",
  ]);
  expect(nav[0]?.parent).toBeUndefined();
  for (const page of nav.slice(1)) {
    expect(page.parent, `${page.id} hangs off the wrong thing`).toBe(
      "subscriptions",
    );
  }
  for (const item of nav) {
    expect(item.requires).toEqual({ subscriptions: ["read"] });
  }
});

/** And it starts with no Shop installed, which is the whole point of the move. */
test("it declares no dependency on the Shop", () => {
  expect(subscriptions.requires ?? []).toEqual([]);
});

/**
 * `active` is the flag the scheduler filters on, and the two doors that pause
 * a subscription did not agree about it.
 *
 * A subscriber pausing from their own portal leaves `active = false`; the
 * business pausing from this screen left it `true`, so a paused subscription
 * still counted towards what the business is owed each month. Worse the other
 * way round: resuming never set it back, so a subscription the *customer*
 * paused and the *business* resumed came back reading "active" on every
 * screen and was never billed again — the scheduler only ever looks at rows
 * with the flag on.
 */
test("pausing takes a subscription out of the billing run, and resuming puts it back", async () => {
  const { subscription } = await makeSubscription();
  const id = subscription.id as string;

  const paused = await app.request(`http://localhost/api/subscriptions/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ action: "pause" }),
  });
  const afterPause = (await paused.json()) as {
    subscription: { status: string; active: boolean };
  };
  expect(afterPause.subscription.status).toBe("paused");
  expect(afterPause.subscription.active).toBe(false);

  // Exactly what the subscriber's own portal leaves behind when they pause.
  await db
    .update(schema.recurringProfiles)
    .set({ status: "paused", active: false })
    .where(eq(schema.recurringProfiles.id, id));

  const resumed = await app.request(
    `http://localhost/api/subscriptions/${id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "resume" }) },
  );
  const afterResume = (await resumed.json()) as {
    subscription: { status: string; active: boolean; nextRunAt: string };
  };
  expect(afterResume.subscription.status).toBe("active");
  expect(afterResume.subscription.active).toBe(true);
  // And the next bill falls in the future, not on a date already passed.
  expect(
    new Date(afterResume.subscription.nextRunAt).getTime(),
  ).toBeGreaterThan(Date.now());
});

/**
 * Pausing is a setting, and off until a business says otherwise.
 *
 * A paused subscriber pays nothing and keeps everything the subscription
 * carries — including a rate granted for keeping it running, which is exactly
 * what founder pricing is. So the default is off, and the refusal is on the
 * route rather than only on the screen: a hidden control is still reachable
 * with a request.
 *
 * James, 2026-09-20: optional, and off for Sentrello.
 */
test("pausing is refused when the business has not turned it on", async () => {
  await db
    .update(subscriptionSettings)
    .set({ allowPause: false })
    .where(eq(subscriptionSettings.organizationId, orgId));

  const { subscription } = await makeSubscription();
  const refused = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "pause" }),
    },
  );
  expect(refused.status).toBe(409);
  // And nothing happened to the subscription it refused to pause.
  const [row] = await db
    .select({ status: schema.recurringProfiles.status })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id as string));
  expect(row?.status).not.toBe("paused");

  await db
    .update(subscriptionSettings)
    .set({ allowPause: true })
    .where(eq(subscriptionSettings.organizationId, orgId));
});

/**
 * The invoice list on a subscriber's card used to be the contact's invoice
 * list.
 *
 * It resolved `contactId` and returned that contact's last fifty invoices —
 * their other subscription, their one-off sales, everything. The heading
 * above the table counts `generatedCount`, which is this subscription's
 * periods alone, so the two disagreed on any customer with more than one
 * thing on the books: N invoices in the heading and N + whatever underneath.
 *
 * A subscription's invoices are the ones this module tied to it — a period
 * it billed, or a mid-period change that raised its own.
 */
test("a subscriber's invoice list is that subscription's, not that customer's", async () => {
  const { subscription: mine } = await makeSubscription();
  const { subscription: other } = await makeSubscription();

  const raise = async (number: string, totalCents: number) => {
    const [invoice] = await db
      .insert(schema.invoices)
      .values({
        organizationId: orgId,
        contactId,
        number,
        status: "open",
        issueDate: new Date(),
        subtotalCents: totalCents,
        taxCents: 0,
        totalCents,
      })
      .returning();
    if (!invoice) throw new Error("no invoice");
    return invoice;
  };
  const billed = async (profileId: string, invoiceId: string, day: number) => {
    await db.insert(schema.recurringPeriods).values({
      organizationId: orgId,
      profileId,
      periodStart: new Date(Date.UTC(2026, 5, day)),
      periodEnd: new Date(Date.UTC(2026, 6, day)),
      invoiceId,
    });
  };

  const first = await raise(`SUB-A1-${suffix}`, 3_900);
  await billed(mine.id as string, first.id, 1);
  // A mid-period upgrade raises its own invoice, and it is this
  // subscription's too.
  const upgrade = await raise(`SUB-A2-${suffix}`, 1_200);
  await db.insert(planChanges).values({
    organizationId: orgId,
    profileId: mine.id as string,
    key: `test:${suffix}`,
    when: "immediate",
    state: "applied",
    fromUnitPriceCents: 3_900,
    fromQuantity: 1,
    toUnitPriceCents: 5_100,
    toQuantity: 1,
    netCents: 1_200,
    taxCents: 0,
    totalCents: 1_200,
    invoiceId: upgrade.id,
  });

  // The same customer's other subscription, and a one-off sale to them.
  const theirOther = await raise(`SUB-B1-${suffix}`, 3_900);
  await billed(other.id as string, theirOther.id, 2);
  const oneOff = await raise(`ONE-OFF-${suffix}`, 25_000);

  const res = await app.request(
    `http://localhost/api/subscriptions/${mine.id}/invoices`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    invoices: { id: string; number: string }[];
    total: number;
  };
  const numbers = body.invoices.map((i) => i.number).sort();
  expect(numbers).toEqual([`SUB-A1-${suffix}`, `SUB-A2-${suffix}`]);
  // The heading reads this, so it has to be the same question as the list.
  expect(body.total).toBe(2);
  expect(numbers).not.toContain(theirOther.number);
  expect(numbers).not.toContain(oneOff.number);
});

/**
 * A subscription sold by a business that does not trade in dollars.
 *
 * `currency: (body.currency as string) ?? "USD"` and no field on the screen
 * asking, so every subscription sold on a GBP or EUR instance was written in
 * dollars. Since no dollar rate is recorded on a business that does not
 * trade in dollars, the billing run then refused the profile — every month,
 * for the lifetime of the customer, quietly. Found 2026-09-28, alongside the
 * same fallback on invoices, quotes and `raiseInvoice`.
 */
test("a subscription is sold in the business's own currency, not the dollar", async () => {
  await db
    .update(schema.organizations)
    .set({ baseCurrency: "GBP" })
    .where(eq(schema.organizations.id, orgId));

  const { subscription } = await makeSubscription();
  expect(subscription.currency).toBe("GBP");

  // And a currency nobody has priced is refused at the sale, rather than at
  // the first run a month later.
  const plan = await makePlan();
  const guess = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id, currency: "JPY" }),
  });
  expect(guess.status).toBe(400);
  expect(((await guess.json()) as { error: string }).error).toContain("JPY");

  await db
    .update(schema.organizations)
    .set({ baseCurrency: "USD" })
    .where(eq(schema.organizations.id, orgId));
});

/**
 * Guessing a portal token is capped, and the cap is in the lookup.
 *
 * This portal is the one that proves it: its own rate limit is keyed on the
 * contact the token resolved to, so a *wrong* token never reached it and the
 * page was open to enumeration as fast as somebody liked. The autopay pages
 * beside it had no limit at all.
 *
 * What a guess costs is the reason it matters. `contactByPortalToken` compares
 * in constant time with no early return — correct, and it means every contact
 * on the instance holding a portal token is loaded and compared on every
 * attempt, wrong ones included. A business with twenty thousand customers was
 * being asked to scan all twenty thousand per guess.
 *
 * Sixty a minute per caller, in the lookup rather than in the four routes that
 * use it, so the fifth route gets the cap by being written.
 */
test("a stranger guessing portal tokens is cut off, holding a real one too", async () => {
  // Minted on first need, which is how a customer gets one in practice.
  const [subscriber] = await db
    .select({
      id: schema.contacts.id,
      portalToken: schema.contacts.portalToken,
    })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contactId))
    .limit(1);
  if (!subscriber) throw new Error("the subscriber is missing");
  const real = await ensurePortalToken(subscriber);

  const guesser = { "x-real-ip": "203.0.113.77" };
  for (let i = 0; i < 70; i += 1) {
    const res = await app.request(
      `http://localhost/portal/invented-token-${i}-aaaaaaaaaaaaaaaaaaaa/subscriptions`,
      { headers: guesser },
    );
    expect(res.status).toBe(404);
  }

  // Spent, so even the right token gets nothing from this caller. The refusal
  // looks like a wrong token on purpose: a 429 would tell somebody their
  // guessing had been noticed.
  const held = await app.request(
    `http://localhost/portal/${real}/subscriptions`,
    { headers: guesser },
  );
  expect(held.status).toBe(404);

  // And the subscriber themselves, arriving from anywhere else, is unaffected.
  const theirs = await app.request(
    `http://localhost/portal/${real}/subscriptions`,
    { headers: { "x-real-ip": "203.0.113.78" } },
  );
  expect(theirs.status).toBe(200);
});

/**
 * What the next invoice will say, asked before it is sent.
 *
 * The decision the nightly run makes, exposed: one subscription's next invoice
 * and the whole of tonight's run. Worth asserting through the route rather than
 * only against the pure function, because the two things the function cannot
 * know are read here — the plan's name and whether the business's prices already
 * contain the tax — and getting the second one wrong is a figure £20 out on a
 * British business and right on an American one.
 */
test("a subscription says what its next invoice will come to", async () => {
  const { subscription } = await makeSubscription();

  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/next-invoice`,
    { headers },
  );
  expect(res.status).toBe(200);
  const { next } = (await res.json()) as {
    next: {
      outcome: string;
      money: { totalCents: number; taxCents: number } | null;
      period: { from: string; to: string } | null;
      says: string;
    };
  };
  expect(next.outcome).toBe("bill");
  // The plan's price, untaxed, because this business has set no tax on it.
  expect(next.money?.totalCents).toBe(3_900);
  expect(next.period).not.toBeNull();
  expect(next.says).toContain("Pro");
});

/** A trial bills nothing, and says when the first invoice comes instead. */
test("a subscription in a trial previews the sentence, not a figure", async () => {
  const { subscription } = await makeSubscription({
    trialEndsAt: new Date(Date.now() + 30 * 86_400_000)
      .toISOString()
      .slice(0, 10),
  });

  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/next-invoice`,
    { headers },
  );
  const { next } = (await res.json()) as {
    next: { outcome: string; money: unknown; says: string };
  };
  expect(next.outcome).toBe("wait");
  expect(next.money).toBeNull();
  expect(next.says).toContain("Free until");
});

/** Somebody else's subscription is not found, rather than forbidden. */
test("the preview of a subscription in another business is a 404", async () => {
  // Real, and removed below, for the same reason as the pause test above: a row
  // cannot belong to an organization that does not exist, and what this proves
  // is that it belongs to somebody else.
  const theirs = await makeOrganization(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [planted] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: theirs,
      contactId,
      kind: "subscription",
      interval: "monthly",
      nextRunAt: new Date(),
      unitPriceCents: 1_000,
    })
    .returning();
  if (!planted) throw new Error("could not plant a profile");

  try {
    const res = await app.request(
      `http://localhost/api/subscriptions/${planted.id}/next-invoice`,
      { headers },
    );
    expect(res.status).toBe(404);
  } finally {
    /*
     * In a `finally`, because this database is shared: a failed assertion that
     * skips the cleanup leaves an organization behind, and the next suite to
     * run finds it and fails for a reason that has nothing to do with it. The
     * gate catches it, which is how this was written the wrong way round once.
     */
    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.organizationId, theirs));
    await dropOrganization(theirs);
  }
});

/**
 * Tonight's run, which exists for the row nobody would otherwise see.
 *
 * A subscription whose plan has been deleted is skipped every night and the
 * only trace is a line in a log. On this screen it is a sentence saying
 * somebody has to fix it.
 */
test("tonight's run names the subscription nothing can bill", async () => {
  const { plan, subscription } = await makeSubscription({
    startsOn: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
  });
  await db
    .delete(schema.billableItems)
    .where(eq(schema.billableItems.id, plan.id));

  const res = await app.request("http://localhost/api/subscriptions/tonight", {
    headers,
  });
  expect(res.status).toBe(200);
  const { run } = (await res.json()) as {
    run: { profileId: string; outcome: string; says: string }[];
  };
  const mine = run.find((r) => r.profileId === subscription.id);
  expect(mine?.outcome).toBe("refuse");
  expect(mine?.says).toContain("deleted");
});

/**
 * And the figure follows the business's pricing convention.
 *
 * A gross-quoting business — the UK, the EU — prices with the tax inside, so
 * £120 is what the customer pays. A preview that multiplied price by quantity
 * and added tax would say £144 here, which is both wrong and the exact bug that
 * was live in the billing run itself until this was built beside it.
 */
test("a gross-quoting business previews the price it quoted", async () => {
  const [vat] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: `VAT ${suffix}`,
      ratePpm: 200_000,
      rateBp: 2_000,
      appliesTo: "sales",
    })
    .returning();
  if (!vat) throw new Error("could not create a tax definition");

  const plan = await makePlan(120_000);
  await db
    .update(schema.billableItems)
    .set({ taxDefinitionId: vat.id })
    .where(eq(schema.billableItems.id, plan.id));

  const made = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id }),
  });
  const { subscription } = (await made.json()) as {
    subscription: { id: string };
  };

  await db
    .insert(schema.invoicingSettings)
    .values({ organizationId: orgId, pricesIncludeTax: true })
    .onConflictDoUpdate({
      target: schema.invoicingSettings.organizationId,
      set: { pricesIncludeTax: true },
    });

  try {
    const res = await app.request(
      `http://localhost/api/subscriptions/${subscription.id}/next-invoice`,
      { headers },
    );
    const { next } = (await res.json()) as {
      next: { money: { totalCents: number; taxCents: number } | null };
    };
    expect(next.money?.totalCents).toBe(120_000);
    expect(next.money?.taxCents).toBe(20_000);
  } finally {
    await db
      .update(schema.invoicingSettings)
      .set({ pricesIncludeTax: false })
      .where(eq(schema.invoicingSettings.organizationId, orgId));
  }
});

// ---------------------------------------------------------------------------
// Metered billing — meters, what a plan charges for them, and the readings
// ---------------------------------------------------------------------------

async function makeMeter(code: string) {
  const res = await app.request("http://localhost/api/subscriptions/meters", {
    method: "POST",
    headers,
    body: JSON.stringify({ code, label: `Meter ${code}`, unit: "call" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { meter: { id: string } }).meter;
}

test("a meter is a code a script sends and a name a customer reads", async () => {
  const meter = await makeMeter(`api-calls-${suffix}`);
  const listed = await app.request(
    "http://localhost/api/subscriptions/meters",
    { headers },
  );
  const { meters: rows } = (await listed.json()) as {
    meters: { id: string; code: string; unit: string }[];
  };
  expect(rows.find((m) => m.id === meter.id)?.unit).toBe("call");
});

/**
 * The code is what a cron job holds in a constant, so it is checked at the door.
 *
 * A code with a space or a capital in it is one a script will get wrong once and
 * then quietly stop recording — which looks exactly like a customer who used
 * nothing.
 */
test("a code that a script could not hold is refused", async () => {
  for (const code of ["API Calls", "api calls", "", "Ünits"]) {
    const res = await app.request("http://localhost/api/subscriptions/meters", {
      method: "POST",
      headers,
      body: JSON.stringify({ code, label: "Anything" }),
    });
    expect(res.status).toBe(400);
  }
});

/** One code per business: a reading naming one can only mean one thing. */
test("a second meter with the same code is a conflict", async () => {
  const code = `dupe-${suffix}`;
  await makeMeter(code);
  const again = await app.request("http://localhost/api/subscriptions/meters", {
    method: "POST",
    headers,
    body: JSON.stringify({ code, label: "The same thing again" }),
  });
  expect(again.status).toBe(409);
});

/**
 * A tier table that cannot be read in one direction is refused at the door.
 *
 * Every one of these would otherwise produce a confident wrong invoice rather
 * than an error: the first because "which tier is 7 in" has two answers, the
 * second because usage above the last tier would have no price at all.
 */
test("an unusable tier table is refused when a plan is priced", async () => {
  const plan = await makePlan();
  const code = `tiers-${suffix}`;
  await makeMeter(code);
  const price = (tiers: unknown, measure = "total") =>
    app.request(
      `http://localhost/api/subscriptions/plans/${plan.id}/usage/Calls`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ measure, tiers }),
      },
    );

  // The last tier still stops, so usage above it has no price at all.
  expect(
    (
      await price([
        {
          blocks: [{ meter: code, blockSize: 1, blocks: 100, blockCents: 100 }],
        },
      ])
    ).status,
  ).toBe(400);
  // A block of nought units prices any quantity at infinity.
  expect(
    (
      await price([
        {
          blocks: [
            { meter: code, blockSize: 0, blocks: null, blockCents: 100 },
          ],
        },
      ])
    ).status,
  ).toBe(400);
  expect((await price([])).status).toBe(400);
  // And a meter nobody has set up is refused by name, rather than priced
  // against nothing — which would be a charge of nought on usage somebody had.
  const unknown = await price([
    {
      blocks: [
        { meter: "not-a-meter", blockSize: 1, blocks: null, blockCents: 1 },
      ],
    },
  ]);
  expect(unknown.status).toBe(400);
  expect(((await unknown.json()) as { error: string }).error).toContain(
    "not-a-meter",
  );

  // A usable one is saved, and reads back.
  const ok = await price([
    { blocks: [{ meter: code, blockSize: 1, blocks: 1_000, blockCents: 0 }] },
    { blocks: [{ meter: code, blockSize: 1, blocks: null, blockCents: 5 }] },
  ]);
  expect(ok.status).toBe(200);

  const listed = await app.request(
    `http://localhost/api/subscriptions/plans/${plan.id}/usage`,
    { headers },
  );
  const { charges } = (await listed.json()) as {
    charges: { name: string; tiers: unknown[] }[];
  };
  expect(charges.find((ch) => ch.name === "Calls")?.tiers).toHaveLength(2);

  /*
   * Repricing replaces rather than adding a second charge of the same name — two
   * would be two invoice lines for one thing, each believing it was the only one.
   */
  await price([
    { blocks: [{ meter: code, blockSize: 1, blocks: null, blockCents: 9 }] },
  ]);
  const again = await app.request(
    `http://localhost/api/subscriptions/plans/${plan.id}/usage`,
    { headers },
  );
  const { charges: once } = (await again.json()) as {
    charges: { name: string }[];
  };
  expect(once.filter((ch) => ch.name === "Calls")).toHaveLength(1);
});

/**
 * Renaming a charge moves it rather than adding a second one beside it.
 *
 * The screen put the new name in the address, and a charge is found by plan and
 * name, so a rename was a new charge — and the old one went on being billed.
 */
test("renaming a usage charge keeps one charge, with its id", async () => {
  const plan = await makePlan();
  const code = `rename-${suffix}`;
  await makeMeter(code);
  const tiers = [
    { blocks: [{ meter: code, blockSize: 1, blocks: null, blockCents: 5 }] },
  ];
  const put = (name: string, body: Record<string, unknown>) =>
    app.request(
      `http://localhost/api/subscriptions/plans/${plan.id}/usage/${name}`,
      { method: "PUT", headers, body: JSON.stringify({ tiers, ...body }) },
    );
  const first = (await (await put("Calls", {})).json()) as {
    charge: { id: string };
  };

  const moved = await put("Calls", { name: "Minutes" });
  expect(moved.status).toBe(200);
  const listed = await app.request(
    `http://localhost/api/subscriptions/plans/${plan.id}/usage`,
    { headers },
  );
  const { charges } = (await listed.json()) as {
    charges: { id: string; name: string }[];
  };
  expect(charges.map((ch) => [ch.id, ch.name])).toEqual([
    [first.charge.id, "Minutes"],
  ]);

  // A name another charge on the plan already has is refused, not merged.
  await put("Texts", {});
  expect((await put("Texts", { name: "Minutes" })).status).toBe(409);
});

/**
 * A peak charge's last tier has to be open, and its limits are checked together.
 *
 * "Up to 100 of bandwidth and up to 500 members, £5" is one tier with two limits
 * and one price — the arrangement that cannot be written as two separate charges,
 * because two would bill a business inside both of them twice.
 */
test("a peak charge is refused unless its last tier is open", async () => {
  const plan = await makePlan();
  const seats = `seats-${suffix}`;
  await makeMeter(seats);
  const price = (tiers: unknown) =>
    app.request(
      `http://localhost/api/subscriptions/plans/${plan.id}/usage/Capacity`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ measure: "peak", tiers }),
      },
    );

  expect(
    (await price([{ limits: [{ meter: seats, max: 10 }], blockCents: 500 }]))
      .status,
  ).toBe(400);

  expect(
    (
      await price([
        { limits: [{ meter: seats, max: 10 }], blockCents: 500 },
        { limits: [{ meter: seats, max: null }], blockCents: 2_000 },
      ])
    ).status,
  ).toBe(200);
});

/**
 * **The one that matters most.** A batch recorded twice is recorded once.
 *
 * The caller is a script on a schedule and every HTTP client retries, so a
 * resent batch is not an edge case — it is Tuesday. Without the reference the
 * customer is charged twice for the same gigabytes, and nothing anywhere says
 * so: the readings are real, the sum is real, the invoice adds up.
 *
 * And a repeat answers 200 with what is on record, because a retry that gets an
 * error retries again.
 */
test("a batch sent twice is recorded once", async () => {
  const meter = await makeMeter(`idem-${suffix}`);
  const plan = await makePlan();
  await app.request(
    `http://localhost/api/subscriptions/plans/${plan.id}/meters/${meter.id}`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        tiers: [{ upTo: null, blockSize: 1, blockCents: 10 }],
      }),
    },
  );
  const made = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id }),
  });
  const { subscription } = (await made.json()) as {
    subscription: { id: string };
  };

  const batch = {
    reference: `nightly-2026-12-01-${suffix}`,
    readings: [{ meter: `idem-${suffix}`, quantity: 400 }],
  };
  const send = () =>
    app.request(
      `http://localhost/api/subscriptions/${subscription.id}/readings`,
      { method: "POST", headers, body: JSON.stringify(batch) },
    );

  const first = await send();
  expect(first.status).toBe(200);
  const second = await send();
  expect(second.status).toBe(200);

  const listed = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    { headers },
  );
  const { total } = (await listed.json()) as { total: number };
  expect(total).toBe(1);
});

/** A batch with no reference is refused, with the reason spelled out. */
test("recording without a reference is refused", async () => {
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ readings: [{ meter: "whatever", quantity: 1 }] }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "reference",
  );
});

/**
 * A reading against a meter nobody has set up is refused by name.
 *
 * The alternative is a script that posts into nothing for a month. "There is no
 * meter called api_calls" is a message somebody can act on; a 200 is not.
 */
test("a reading naming a meter that does not exist says so", async () => {
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        reference: `no-such-${suffix}`,
        readings: [{ meter: "not-a-meter", quantity: 1 }],
      }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "not-a-meter",
  );
});

/**
 * A date that is not a date is refused rather than stamped `now`.
 *
 * Quietly using the current time moves usage into the wrong billing period,
 * which is a wrong invoice that reconciles.
 */
test("a reading with an unreadable date is refused", async () => {
  const code = `dated-${suffix}`;
  await makeMeter(code);
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        reference: `bad-date-${suffix}`,
        readings: [{ meter: code, quantity: 1, at: "last Tuesday" }],
      }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "not a date",
  );
});

/**
 * A list is not a date, and not a count either.
 *
 * `new Date(String(["500"]))` is the year 500, and `Number(["400"])` is 400,
 * so a reading sent with either wrapped in a list was recorded as if it were
 * the value inside — usage from fifteen centuries ago, billed.
 */
test("a reading with its date or its quantity in a list is refused", async () => {
  const code = `listed-${suffix}`;
  await makeMeter(code);
  const { subscription } = await makeSubscription();
  for (const [i, reading] of [
    { meter: code, quantity: 1, at: ["500"] },
    { meter: code, quantity: ["400"] },
    { meter: code, quantity: [] },
    // `Number([])` is 0, which passed as a cost of nothing.
    { meter: code, quantity: 1, amountMicros: [] },
    { meter: code, quantity: 1, amountMicros: ["400000"] },
  ].entries()) {
    const res = await app.request(
      `http://localhost/api/subscriptions/${subscription.id}/readings`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          reference: `listed-${i}-${suffix}`,
          readings: [reading],
        }),
      },
    );
    expect(res.status, `${JSON.stringify(reading)} was accepted`).toBe(400);
  }
});

/** A fraction of a unit is refused: a block count is money. */
test("a fractional reading is refused", async () => {
  const code = `frac-${suffix}`;
  await makeMeter(code);
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        reference: `frac-batch-${suffix}`,
        readings: [{ meter: code, quantity: 1.5 }],
      }),
    },
  );
  expect(res.status).toBe(400);
});

/** Somebody else's subscription cannot be metered. */
test("recording against another business's subscription is a 404", async () => {
  const theirs = await makeOrganization(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );
  const [planted] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: theirs,
      contactId,
      kind: "subscription",
      interval: "monthly",
      nextRunAt: new Date(),
      unitPriceCents: 1_000,
    })
    .returning();

  try {
    const res = await app.request(
      `http://localhost/api/subscriptions/${planted?.id}/readings`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          reference: `intrude-${suffix}`,
          readings: [{ meter: "anything", quantity: 1 }],
        }),
      },
    );
    expect(res.status).toBe(404);
  } finally {
    // As above: a shared database, cleaned up whether or not the assertion held.
    await db
      .delete(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.organizationId, theirs));
    await dropOrganization(theirs);
  }
});

test("a customer or a plan sent as something other than an id is refused", async () => {
  const plan = await makePlan();
  for (const body of [
    { contactId: [contactId], planItemId: plan.id },
    { contactId, planItemId: { id: plan.id } },
    { contactId, planItemId: "pro" },
  ]) {
    const res = await app.request("http://localhost/api/subscriptions", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect([body, res.status]).toEqual([body, 400]);
  }

  // A change of plan sent the wrong shape used to read as no change at all.
  const { subscription } = await makeSubscription();
  const other = await makePlan(9_900);
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ planItemId: [other.id] }),
    },
  );
  expect(res.status).toBe(400);
  const [after] = await db
    .select({ planItemId: schema.recurringProfiles.planItemId })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id as string));
  expect(after?.planItemId).toBe(subscription.planItemId as string);
});

/*
 * Withdrawn is withdrawn for a sale made by request, not only on the screen.
 *
 * The screen left a withdrawn plan out of its pickers, and a request naming
 * one sold it to a new customer or moved an existing one onto it.
 */
test("a withdrawn plan is neither sold nor moved onto", async () => {
  const { subscription } = await makeSubscription();
  const gone = await makePlan(9_900);
  const withdrawn = await app.request(
    `http://localhost/api/subscriptions/plans/${gone.id}`,
    { method: "DELETE", headers },
  );
  expect(withdrawn.status).toBe(200);

  const sold = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: gone.id }),
  });
  expect(sold.status, "a withdrawn plan was sold").toBe(400);

  const moved = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ planItemId: gone.id }),
    },
  );
  expect(moved.status, "a subscription was moved onto a withdrawn plan").toBe(
    400,
  );
  const [after] = await db
    .select({ planItemId: schema.recurringProfiles.planItemId })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, String(subscription.id)));
  expect(after?.planItemId).not.toBe(gone.id);
});

/*
 * The same from the business's own screen: a subscription parked unpaid, or
 * stopped at its end date, is off, and pause-then-resume was a way back on.
 */
test("a subscription parked or past its end cannot be paused", async () => {
  for (const off of [
    { status: "unpaid", active: false },
    { status: "active", active: false },
  ]) {
    const { subscription } = await makeSubscription();
    const id = subscription.id as string;
    await db
      .update(schema.recurringProfiles)
      .set(off)
      .where(eq(schema.recurringProfiles.id, id));
    const res = await app.request(`http://localhost/api/subscriptions/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "pause" }),
    });
    expect(res.status, `${off.status} and off was paused`).toBe(409);
  }
});

/*
 * Nor can its seats or its plan be changed: the change prorated against the
 * period last billed and put the difference to the card of somebody the
 * business had stopped billing.
 */
test("a subscription parked or past its end cannot have its terms changed", async () => {
  for (const off of [
    { status: "unpaid", active: false },
    { status: "active", active: false },
  ]) {
    const { subscription } = await makeSubscription();
    const id = subscription.id as string;
    await db
      .update(schema.recurringProfiles)
      .set(off)
      .where(eq(schema.recurringProfiles.id, id));
    const res = await app.request(`http://localhost/api/subscriptions/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ quantity: 5 }),
    });
    expect(res.status, `${off.status} and off had its seats changed`).toBe(409);
    const [after] = await db
      .select({ quantity: schema.recurringProfiles.quantity })
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.id, id));
    expect(after?.quantity).toBe(subscription.quantity as number);
  }
});

test("an archived meter is not priced onto a plan, and one priced before stays", async () => {
  const plan = await makePlan();
  const code = `shelved-${suffix}`;
  const meter = await makeMeter(code);
  const price = (charge: string) =>
    app.request(
      `http://localhost/api/subscriptions/plans/${plan.id}/usage/${charge}`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          tiers: [
            {
              blocks: [
                { meter: code, blockSize: 1, blocks: null, blockCents: 5 },
              ],
            },
          ],
        }),
      },
    );
  // Priced while in use, then archived.
  expect((await price("Before")).status).toBe(200);
  const archived = await app.request(
    `http://localhost/api/subscriptions/meters/${meter.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ archived: true }) },
  );
  expect(archived.status).toBe(200);

  expect((await price("After")).status, "an archived meter was priced").toBe(
    400,
  );
  // The charge that already priced it can still be edited.
  expect((await price("Before")).status).toBe(200);
});

/**
 * A figure too big for where it is kept.
 *
 * A price is kept in a 32-bit column, and so is what each invoice comes to.
 * Past $21,474,836.47 either one reached Postgres as "integer out of range"
 * and came back as a server error; or, for seats times a price that each fit,
 * it was accepted and failed later in the night's billing run.
 */
test("a $30M plan price is refused by name, not with a server error", async () => {
  const res = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Fleet",
      unitPriceCents: 3_000_000_000,
      billingInterval: "monthly",
    }),
  });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("unitPriceCents");
});

test("seats times a price past what an invoice keeps is refused when subscribing and changing", async () => {
  const plan = await makePlan(1_000_000);
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: plan.id, quantity: 4_000 }),
  });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("quantity");

  const { subscription } = await makeSubscription();
  const changed = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ unitPriceCents: 1_000_000, quantity: 4_000 }),
    },
  );
  expect(changed.status).toBe(400);
  expect(JSON.stringify(await changed.json())).toContain("quantity");
});

test("a reading past what a column keeps is refused by name, not with a server error", async () => {
  await makeMeter(`huge-${suffix}`);
  const { subscription } = await makeSubscription();
  const res = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}/readings`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        reference: `huge-${suffix}`,
        readings: [{ meter: `huge-${suffix}`, quantity: 3_000_000_000 }],
      }),
    },
  );
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("readings[0].quantity");
});

/**
 * The day it bills on is written down where it starts, and where it is moved.
 *
 * `nextRunAt` alone cannot say "the 31st" once February has clamped it, so a
 * subscription that started on the 31st stayed on the 28th for good.
 */
test("a subscription keeps the day of the month it started on, or was moved to", async () => {
  const { subscription } = await makeSubscription({ startsOn: "2027-01-31" });
  expect(subscription.anchorDay).toBe(31);

  const moved = await app.request(
    `http://localhost/api/subscriptions/${subscription.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ nextRunAt: "2027-02-15" }),
    },
  );
  expect(moved.status).toBe(200);
  const [row] = await db
    .select({ anchorDay: schema.recurringProfiles.anchorDay })
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, subscription.id as string));
  expect(row?.anchorDay).toBe(15);
});

/**
 * An action it does not know, or a field it does not write, is refused.
 *
 * `"pasue"` matched none of the four actions and was answered 200 with
 * whatever else was in the body — the subscription went on running and the
 * caller was told it had paused. The read answers with the whole row, and a
 * trial end or a status sent back here was answered 200 and kept as it was.
 */
test("a subscription's edit refuses an unknown action and a field it cannot write", async () => {
  const { subscription } = await makeSubscription();
  const patch = (body: Record<string, unknown>) =>
    app.request(`http://localhost/api/subscriptions/${subscription.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  for (const [field, body] of [
    ["action", { action: "pasue", autoSend: false }],
    ["immediately", { action: "pause", immediately: true }],
    ["trialEndsAt", { autoSend: false, trialEndsAt: "2027-01-01" }],
    ["startsOn", { autoSend: false, startsOn: "2027-01-01" }],
    ["status", { autoSend: false, status: "cancelled" }],
    ["interval", { autoSend: false, interval: "yearly" }],
    ["contactId", { autoSend: false, contactId: crypto.randomUUID() }],
    ["planItemId", { planItemId: null }],
  ] as const) {
    const res = await patch(body);
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }

  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, String(subscription.id)));
  expect(row?.status).toBe(String(subscription.status));
  expect(row?.autoSend).toBe(Boolean(subscription.autoSend));
  expect(row?.trialEndsAt).toBeNull();

  // What the screens send still works.
  expect((await patch({ action: "cancel", immediately: true })).status).toBe(
    200,
  );
});

/**
 * A plan's edit changes how it collects, and nothing else.
 *
 * Its name and price belong to the catalogue item it sells, and sent here
 * beside `autoCollect` they were answered 200 and kept as they were.
 */
test("a plan's name or price sent to its edit is refused by name", async () => {
  const plan = await makePlan(2_500);
  for (const [field, value] of [
    ["name", "Renamed"],
    ["unitPriceCents", 9_900],
    ["billingInterval", "yearly"],
  ] as const) {
    const res = await app.request(
      `http://localhost/api/subscriptions/plans/${plan.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ autoCollect: false, [field]: value }),
      },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [item] = await db
    .select()
    .from(schema.billableItems)
    .where(eq(schema.billableItems.id, plan.id));
  expect(item?.unitPriceCents).toBe(2_500);
  expect(item?.billingInterval).toBe("monthly");
});

/**
 * A meter's code is fixed, its label cannot be emptied, and "false" is not
 * a yes.
 *
 * The code and a blank label sent beside another change were answered 200
 * and kept as they were; `archived: "false"` archived it, being a non-empty
 * string.
 */
test("a meter's edit refuses its code, a blank label and an archive flag in words", async () => {
  const meter = await makeMeter(`edits-${suffix}`);
  const patch = (body: Record<string, unknown>) =>
    app.request(`http://localhost/api/subscriptions/meters/${meter.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  for (const [field, body] of [
    ["code", { unit: "request", code: "renamed" }],
    ["label", { unit: "request", label: "   " }],
    ["archived", { archived: "false" }],
  ] as const) {
    const res = await patch(body);
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const listed = await app.request(
    "http://localhost/api/subscriptions/meters",
    { headers },
  );
  const { meters: rows } = (await listed.json()) as {
    meters: { id: string; code: string; unit: string; archivedAt: unknown }[];
  };
  const after = rows.find((m) => m.id === meter.id);
  expect(after?.code).toBe(`edits-${suffix}`);
  expect(after?.unit).toBe("call");
  expect(after?.archivedAt ?? null).toBeNull();
});
