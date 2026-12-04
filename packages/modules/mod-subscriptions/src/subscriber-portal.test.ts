import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import {
  createModuleApp,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import { runAutopay } from "./autopay";
import subscriptions from "./index";
import { cardsOnFile, dunningCycles, subscriptionSettings } from "./schema";
import { subscriberPortalRaceWindowForTest } from "./subscriber-portal";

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
 * A subscriber's own pause, resume and cancel, from the portal link — the
 * same credential this module already hands out for viewing an invoice and
 * saving a card. Nearly every check here is a refusal or an isolation, on
 * purpose: whether a subscriber can pause their own subscription is obvious
 * the first time anybody tries it, whether a stranger can reach somebody
 * else's is not, and it is the only thing on these routes that would
 * genuinely hurt somebody.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
process.env.SENTRELLO_BASE_URL ||= "http://localhost:5991";

const app = registerForTest(subscriptions);

let orgId: string;
let userId: string;
let headers: Headers;

async function makePlanAndSub(contactId: string, interval = "monthly") {
  const plan = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Club ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: 3_900,
      billingInterval: interval,
    }),
  });
  const { plan: made } = (await plan.json()) as { plan: { id: string } };
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId, planItemId: made.id }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: { id: string; nextRunAt: string };
  };
  return subscription;
}

async function contactWithToken(email: string) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: email, email })
    .returning();
  if (!contact) throw new Error("could not create contact");
  const token = await ensurePortalToken(contact);
  return { id: contact.id, token };
}

async function profileRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, id));
  return row;
}

async function raiseOpenInvoice(profileId: string, contactId: string) {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `SUB-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: new Date(),
      dueDate: new Date(Date.now() + 30 * 24 * 3600_000),
      subtotalCents: 3_900,
      totalCents: 3_900,
    })
    .returning();
  if (!invoice) throw new Error("could not raise test invoice");
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId,
    periodStart: new Date(),
    periodEnd: new Date(Date.now() + 30 * 24 * 3600_000),
    invoiceId: invoice.id,
  });
  return invoice;
}

/** Σdebits − Σcredits across this org's ledger. Zero or the books lie. */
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

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `portal-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Portal ${suffix}`, slug: `portal-${suffix}` },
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
  for (const [table, column] of [
    [cardsOnFile, cardsOnFile.organizationId],
    [dunningCycles, dunningCycles.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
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

// ---------------------------------------------------------------------------

test("an unknown token reaches nothing", async () => {
  const res = await app.request(
    "http://localhost/portal/not-a-real-token/subscriptions",
  );
  expect(res.status).toBe(404);
});

test("a subscriber sees their own subscription and nobody else's", async () => {
  resetRateLimits();
  const bob = await contactWithToken(`bob-${suffix}@example.com`);
  const alice = await contactWithToken(`alice-${suffix}@example.com`);
  const sub = await makePlanAndSub(bob.id);

  const his = await app.request(
    `http://localhost/portal/${bob.token}/subscriptions`,
  );
  expect(his.status).toBe(200);
  const hisBody = (await his.json()) as { subscriptions: { id: string }[] };
  expect(hisBody.subscriptions.map((s) => s.id)).toEqual([sub.id]);

  const hers = await app.request(
    `http://localhost/portal/${alice.token}/subscriptions`,
  );
  const hersBody = (await hers.json()) as { subscriptions: unknown[] };
  expect(hersBody.subscriptions).toHaveLength(0);

  // And she cannot cancel it by naming it — the whole point.
  const attempt = await app.request(
    `http://localhost/portal/${alice.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    },
  );
  expect(attempt.status).toBe(404);
  expect((await profileRow(sub.id))?.status).toBe("active");
});

test("pausing your own subscription stops it from billing, visibly", async () => {
  resetRateLimits();
  const carol = await contactWithToken(`carol-${suffix}@example.com`);
  const sub = await makePlanAndSub(carol.id);
  await raiseOpenInvoice(sub.id, carol.id);

  const res = await app.request(
    `http://localhost/portal/${carol.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    },
  );
  expect(res.status).toBe(200);
  const after = await profileRow(sub.id);
  expect(after?.status).toBe("paused");
  expect(after?.active).toBe(false);

  // The business sees it on the staff screen, not just in the database.
  const staffList = await app.request("http://localhost/api/subscriptions", {
    headers,
  });
  const { subscriptions } = (await staffList.json()) as {
    subscriptions: { id: string; status: string }[];
  };
  expect(subscriptions.find((s) => s.id === sub.id)?.status).toBe("paused");

  // The morning sweep does not touch it: paused is excluded before any
  // processor is ever asked about a card.
  const tally = await runAutopay(businessMorning(), null);
  expect(tally.charged).toBe(0);
  const [cycle] = await db
    .select()
    .from(dunningCycles)
    .where(eq(dunningCycles.profileId, sub.id));
  expect(cycle).toBeUndefined();

  // Pausing twice is a no-op, not an error.
  const again = await app.request(
    `http://localhost/portal/${carol.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    },
  );
  expect(again.status).toBe(200);
  expect(await trialBalance()).toBe(0);
});

test("resuming a long-paused weekly subscription lands a week out, not a month", async () => {
  resetRateLimits();
  const dana = await contactWithToken(`dana-${suffix}@example.com`);
  const sub = await makePlanAndSub(dana.id, "weekly");
  await db
    .update(schema.recurringProfiles)
    .set({
      status: "paused",
      active: false,
      nextRunAt: new Date(Date.now() - 40 * 24 * 3600_000),
    })
    .where(eq(schema.recurringProfiles.id, sub.id));

  const res = await app.request(
    `http://localhost/portal/${dana.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "resume" }),
    },
  );
  expect(res.status).toBe(200);

  const after = await profileRow(sub.id);
  expect(after?.status).toBe("active");
  expect(after?.active).toBe(true);
  const daysOut =
    ((after?.nextRunAt.getTime() ?? 0) - Date.now()) / (24 * 3600_000);
  expect(daysOut).toBeGreaterThan(0);
  expect(daysOut).toBeLessThanOrEqual(7);
});

test("a double-clicked resume acts once", async () => {
  resetRateLimits();
  const erin = await contactWithToken(`erin-${suffix}@example.com`);
  const sub = await makePlanAndSub(erin.id, "weekly");
  await db
    .update(schema.recurringProfiles)
    .set({
      status: "paused",
      active: false,
      nextRunAt: new Date(Date.now() - 40 * 24 * 3600_000),
    })
    .where(eq(schema.recurringProfiles.id, sub.id));

  // Forces the two requests' reads to actually overlap, the way two browser
  // tabs a few milliseconds apart would — without this, both promises can
  // resolve too close together in the same process to ever really race, and
  // the assertion below would pass whether or not the advisory lock exists.
  subscriberPortalRaceWindowForTest(
    () => new Promise((r) => setTimeout(r, 50)),
  );
  const fire = () =>
    app.request(
      `http://localhost/portal/${erin.token}/subscriptions/${sub.id}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "resume" }),
      },
    );
  const [a, b] = await Promise.all([fire(), fire()]);
  subscriberPortalRaceWindowForTest(null);
  const statuses = [a.status, b.status].sort();
  // One request performs the transition; the other, serialized behind the
  // advisory lock, finds it already done and is refused rather than
  // repeating the arithmetic.
  expect(statuses).toEqual([200, 409]);

  const after = await profileRow(sub.id);
  expect(after?.status).toBe("active");
  const daysOut =
    ((after?.nextRunAt.getTime() ?? 0) - Date.now()) / (24 * 3600_000);
  // Resumed exactly once — a second, uncaught resume stepping forward again
  // would land this two weeks out instead of one.
  expect(daysOut).toBeGreaterThan(0);
  expect(daysOut).toBeLessThanOrEqual(7);
});

test("cancelling your own ends it at the paid-for date, not today, and can be undone", async () => {
  resetRateLimits();
  const frank = await contactWithToken(`frank-${suffix}@example.com`);
  const sub = await makePlanAndSub(frank.id);
  const before = await profileRow(sub.id);
  if (!before) throw new Error("no subscription");

  const res = await app.request(
    `http://localhost/portal/${frank.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    },
  );
  expect(res.status).toBe(200);
  const { endsAt } = (await res.json()) as { endsAt: string };
  expect(new Date(endsAt).getTime()).toBe(before.nextRunAt.getTime());

  const cancelling = await profileRow(sub.id);
  // Visible with its end date — not flipped to "cancelled" today, which
  // would say the subscriber's paid-for time was taken from them.
  expect(cancelling?.status).not.toBe("cancelled");
  expect(cancelling?.cancelAt?.getTime()).toBe(before.nextRunAt.getTime());
  expect(cancelling?.cancelledAt).not.toBeNull();

  const undo = await app.request(
    `http://localhost/portal/${frank.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "uncancel" }),
    },
  );
  expect(undo.status).toBe(200);
  const restored = await profileRow(sub.id);
  expect(restored?.status).toBe("active");
  expect(restored?.cancelAt).toBeNull();
  expect(restored?.cancelledAt).toBeNull();
  expect(await trialBalance()).toBe(0);
});

test("a lapsed licence changes nothing about this surface", async () => {
  resetRateLimits();
  const gina = await contactWithToken(`gina-${suffix}@example.com`);
  const sub = await makePlanAndSub(gina.id);

  const lapsed = registerForTest(subscriptions, createModuleApp(), () => false);
  const res = await lapsed.request(
    `http://localhost/portal/${gina.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    },
  );
  // Not gated: a subscriber's way to stop being billed does not depend on
  // the business's licence.
  expect(res.status).toBe(200);
  expect((await profileRow(sub.id))?.status).toBe("paused");
});

/**
 * The page a customer actually gets, and the buttons on it.
 *
 * The account page links here as "View". Until 21 September that handed
 * somebody a wall of JSON with `unitPriceCents` in it — reported by James,
 * who clicked his own demo's link.
 */
test("a browser gets a page, and a machine still gets the JSON", async () => {
  resetRateLimits();
  const reader = await contactWithToken(`reader-${suffix}@example.com`);
  await makePlanAndSub(reader.id);

  const asBrowser = await app.request(
    `http://localhost/portal/${reader.token}/subscriptions`,
    { headers: { accept: "text/html,application/xhtml+xml" } },
  );
  expect(asBrowser.status).toBe(200);
  expect(asBrowser.headers.get("content-type")).toContain("text/html");
  const html = await asBrowser.text();
  expect(html).toContain("Your subscriptions");
  // The figures a person reads, not the ones a program does.
  expect(html).not.toContain("unitPriceCents");
  expect(html).toContain("Cancel it");

  const asClient = await app.request(
    `http://localhost/portal/${reader.token}/subscriptions`,
    { headers: { accept: "application/json" } },
  );
  const body = (await asClient.json()) as { subscriptions: unknown[] };
  expect(body.subscriptions).toHaveLength(1);
});

test("a button on that page works without JavaScript", async () => {
  resetRateLimits();
  const clicker = await contactWithToken(`clicker-${suffix}@example.com`);
  const sub = await makePlanAndSub(clicker.id);

  const form = new FormData();
  form.set("action", "cancel");
  const res = await app.request(
    `http://localhost/portal/${clicker.token}/subscriptions/${sub.id}`,
    { method: "POST", body: form },
  );

  // See Other, so refreshing the page is not a second cancellation.
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toContain(
    `/portal/${clicker.token}/subscriptions`,
  );
  expect((await profileRow(sub.id))?.cancelAt).not.toBeNull();
});

test("the colours a customer chose follow them onto this page", async () => {
  /*
   * One cookie across every customer-facing page: somebody who picked dark on
   * their account met a white subscriptions page one click later, which is
   * the fault this shares with every other page they can reach.
   */
  resetRateLimits();
  const reader = await contactWithToken(`themed-${suffix}@example.com`);
  await makePlanAndSub(reader.id);
  const url = `http://localhost/portal/${reader.token}/subscriptions`;

  const asked = await app.request(`${url}?theme=dark`, {
    headers: { accept: "text/html" },
  });
  expect(asked.headers.get("set-cookie")).toContain("sentrello_theme=dark");
  expect(await asked.text()).toContain('data-theme="dark"');

  const carried = await app.request(url, {
    headers: { accept: "text/html", cookie: "sentrello_theme=dark" },
  });
  const html = await carried.text();
  expect(html).toContain('data-theme="dark"');
  // And the switch offers the way back, pointing at this page.
  expect(html).toContain(`/portal/${reader.token}/subscriptions?theme=light`);
});

/*
 * Parked is not pausable.
 *
 * Dunning parks a subscription it could not collect as `unpaid`, and only a
 * payment is meant to bring it back. Pausing it from the portal and resuming
 * it the next minute wrote it active and billing again, the debt still owed.
 */
test("a subscription parked unpaid cannot be paused back to life", async () => {
  resetRateLimits();
  const dee = await contactWithToken(`dee-${suffix}@example.com`);
  const sub = await makePlanAndSub(dee.id);
  await db
    .update(schema.recurringProfiles)
    .set({ status: "unpaid", active: false })
    .where(eq(schema.recurringProfiles.id, sub.id));

  const res = await app.request(
    `http://localhost/portal/${dee.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    },
  );
  expect(res.status, "a parked subscription was paused").toBe(409);
  const after = await profileRow(sub.id);
  expect(after?.status).toBe("unpaid");
  expect(after?.active).toBe(false);
});

test("a cancellation cannot be taken back once the date has come", async () => {
  resetRateLimits();
  const gil = await contactWithToken(`gil-${suffix}@example.com`);
  const sub = await makePlanAndSub(gil.id);
  // Where the run leaves one it ended at its date.
  const endedAt = new Date("2026-09-30T00:00:00Z");
  await db
    .update(schema.recurringProfiles)
    .set({
      status: "cancelled",
      active: false,
      cancelAt: endedAt,
      cancelledAt: endedAt,
    })
    .where(eq(schema.recurringProfiles.id, sub.id));

  const res = await app.request(
    `http://localhost/portal/${gil.token}/subscriptions/${sub.id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "uncancel" }),
    },
  );
  expect(res.status, "an ended subscription was un-cancelled").toBe(409);
  const after = await profileRow(sub.id);
  expect(after?.cancelAt?.getTime()).toBe(endedAt.getTime());
  expect(after?.cancelledAt?.getTime()).toBe(endedAt.getTime());
});
