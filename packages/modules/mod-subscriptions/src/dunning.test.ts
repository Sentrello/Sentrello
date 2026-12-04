import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  postInvoiceIssued,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import { manualAttempt, runDunning } from "./dunning";
import subscriptions from "./index";
import { dunningCycles, dunningSettings, subscriptionSettings } from "./schema";

/**
 * Today, at ten in the morning, because the round now asks what hour it is.
 *
 * A dunning letter goes out at eight in the morning *where the business is*, so
 * the hour on the clock decides whether anything is sent. These tests used
 * `new Date()` and were therefore green all afternoon and red before eight — a
 * suite that depends on the hour somebody happens to run it is not a suite. The
 * day stays today's, because every date here is an offset from now.
 */
function businessMorning(): Date {
  const at = new Date();
  at.setUTCHours(10, 0, 0, 0);
  return at;
}

/**
 * Dunning, walked through a whole cycle with the clock in hand.
 *
 * The scheduler that raises subscription invoices lives outside this
 * repository, so each test stands in for it the way the scheduler's own
 * records would look: an invoice, its ledger entry, and a `recurringPeriods`
 * row tying it to the profile. What is under test is everything after that —
 * the failure being noticed, the cadence, the letters, the recovery, and the
 * parking at the end.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(subscriptions);

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number, from = new Date()) =>
  new Date(from.getTime() - n * DAY_MS);
const daysOn = (n: number, from = new Date()) =>
  new Date(from.getTime() + n * DAY_MS);

let orgId: string;
let userId: string;
let headers: Headers;
let contactId: string;

/** Every letter the fake mail server accepted. */
const outbox: { to: string; subject: string; html: string }[] = [];
const mailer = {
  send: async (m: { to: string; subject: string; html: string }) => {
    outbox.push(m);
  },
};

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );

  const signUp = await signUpAsOwner({
    email: `dunning-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Dunning ${suffix}`, slug: `dunning-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  /*
   * Pausing is off unless a business turns it on. This suite is about what
   * the dunning cycle does to a paused subscription, so the switch is on and
   * a refusal here would mean the pause itself broke.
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
    .values({
      organizationId: orgId,
      name: "Kettle & Sons",
      email: "billing@kettle.test",
    })
    .returning();
  if (!contact) throw new Error("could not create test contact");
  contactId = contact.id;
});

afterAll(async () => {
  // Journal lines carry no organizationId of their own; they go by entry.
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
    [dunningCycles, dunningCycles.organizationId],
    [dunningSettings, dunningSettings.organizationId],
    [schema.recurringPeriods, schema.recurringPeriods.organizationId],
    [schema.payments, schema.payments.organizationId],
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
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

async function makeSubscription(withContactId = contactId) {
  const plan = await app.request("http://localhost/api/subscriptions/plans", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Club ${crypto.randomUUID().slice(0, 4)}`,
      unitPriceCents: 2_500,
      billingInterval: "monthly",
    }),
  });
  const { plan: made } = (await plan.json()) as { plan: { id: string } };
  const res = await app.request("http://localhost/api/subscriptions", {
    method: "POST",
    headers,
    body: JSON.stringify({ contactId: withContactId, planItemId: made.id }),
  });
  expect(res.status).toBe(201);
  const { subscription } = (await res.json()) as {
    subscription: { id: string };
  };
  return subscription;
}

/**
 * What the scheduler leaves behind when it bills a period: the invoice, its
 * balanced issue entry in the ledger, and the period row that ties it back.
 */
async function billed(
  profileId: string,
  issuedOn: Date,
  totalCents = 2_500,
): Promise<string> {
  const [invoice] = await db
    .insert(schema.invoices)
    .values({
      organizationId: orgId,
      contactId,
      number: `SUB-${crypto.randomUUID().slice(0, 8)}`,
      status: "open",
      issueDate: issuedOn,
      dueDate: daysOn(30, issuedOn),
      subtotalCents: totalCents,
      totalCents,
    })
    .returning();
  if (!invoice) throw new Error("could not raise test invoice");
  await postInvoiceIssued(orgId, { ...invoice, taxCents: 0 });
  await db.insert(schema.recurringPeriods).values({
    organizationId: orgId,
    profileId,
    periodStart: issuedOn,
    periodEnd: daysOn(30, issuedOn),
    invoiceId: invoice.id,
  });
  return invoice.id;
}

/** A payment recorded the way the payment route records one: money and entry. */
async function paid(invoiceId: string, amountCents: number) {
  const [payment] = await db
    .insert(schema.payments)
    .values({ organizationId: orgId, invoiceId, amountCents })
    .returning();
  const [cash, ar] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.cash),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
  ]);
  await postJournalEntry(orgId, "Payment", `payment:${payment?.id}`, [
    { accountId: cash, debitCents: amountCents },
    { accountId: ar, creditCents: amountCents },
  ]);
  await db
    .update(schema.invoices)
    .set({ status: "paid" })
    .where(eq(schema.invoices.id, invoiceId));
}

async function cycleFor(profileId: string) {
  const [cycle] = await db
    .select()
    .from(dunningCycles)
    .where(eq(dunningCycles.profileId, profileId));
  return cycle;
}

async function profileRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.recurringProfiles)
    .where(eq(schema.recurringProfiles.id, id));
  return row;
}

/**
 * Close every cycle still collecting, so a clock-turning test hears only its
 * own letters. The job is deliberately global — one run serves the whole
 * instance — which means an earlier test's cycle would otherwise fire during
 * a later test's march through the calendar.
 */
async function quiet() {
  await db
    .update(dunningCycles)
    .set({ state: "recovered", nextAttemptAt: null, closedAt: new Date() })
    .where(
      and(
        eq(dunningCycles.organizationId, orgId),
        eq(dunningCycles.state, "collecting"),
      ),
    );
  // And detach the earlier tests' billed periods: a test that marches two
  // weeks into the future would otherwise find a younger test's invoice
  // "now" old enough to open a fresh cycle for.
  await db
    .delete(schema.recurringPeriods)
    .where(eq(schema.recurringPeriods.organizationId, orgId));
}

/** Σdebits − Σcredits across this business's whole ledger. Zero or the books lie. */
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

// ---------------------------------------------------------------------------

test("an invoice unpaid past the quiet period opens a cycle and tells the customer", async () => {
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, now)); // default quiet period is 3 days

  outbox.length = 0;
  const tally = await runDunning(now, mailer);
  expect(tally.opened).toBe(1);

  const cycle = await cycleFor(sub.id);
  expect(cycle?.state).toBe("collecting");
  expect(cycle?.attempts).toHaveLength(1);
  expect(cycle?.attempts[0]?.kind).toBe("notice");
  expect(cycle?.attempts[0]?.emailed).toBe(true);
  // first retry falls retryDays[0] = 3 days out
  expect(cycle?.nextAttemptAt?.getTime()).toBe(daysOn(3, now).getTime());

  const profile = await profileRow(sub.id);
  expect(profile?.status).toBe("past_due");
  expect(profile?.active).toBe(true); // service keeps delivering during dunning

  expect(outbox).toHaveLength(1);
  expect(outbox[0]?.to).toBe("billing@kettle.test");
  expect(outbox[0]?.subject).toContain("didn't go through");
});

test("an invoice still inside the quiet period is left alone", async () => {
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(1, now));

  await runDunning(now, mailer);
  expect(await cycleFor(sub.id)).toBeUndefined();
  expect((await profileRow(sub.id))?.status).toBe("active");
});

test("the cadence is honoured: nothing goes out before its day, letters go on theirs", async () => {
  await quiet();
  const start = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, start));
  await runDunning(start, mailer);

  // The same day again, and the day before the retry: silence.
  outbox.length = 0;
  await runDunning(start, mailer);
  await runDunning(daysOn(2, start), mailer);
  expect(outbox).toHaveLength(0);
  expect((await cycleFor(sub.id))?.attempts).toHaveLength(1);

  // Day 3: the first retry.
  await runDunning(daysOn(3, start), mailer);
  let cycle = await cycleFor(sub.id);
  expect(cycle?.attempts).toHaveLength(2);
  expect(cycle?.attempts[1]?.kind).toBe("retry");
  expect(outbox).toHaveLength(1);
  expect(outbox[0]?.subject).toContain("Still unpaid");
  // and the next one is scheduled from the cycle's start, not from today
  expect(cycle?.nextAttemptAt?.getTime()).toBe(
    (cycle?.startedAt.getTime() ?? 0) + 7 * DAY_MS,
  );

  // Day 7: the second retry. Day 14: the final notice — tested below.
  await runDunning(daysOn(7, start), mailer);
  cycle = await cycleFor(sub.id);
  expect(cycle?.attempts).toHaveLength(3);
  expect(cycle?.state).toBe("collecting");
});

test("a payment recovers the subscription and the books stay balanced", async () => {
  await quiet();
  const now = businessMorning();
  const sub = await makeSubscription();
  const invoiceId = await billed(sub.id, daysAgo(5, now));
  await runDunning(now, mailer);
  expect((await profileRow(sub.id))?.status).toBe("past_due");

  await paid(invoiceId, 2_500);
  outbox.length = 0;
  const tally = await runDunning(daysOn(3, now), mailer);
  expect(tally.recovered).toBe(1);

  const cycle = await cycleFor(sub.id);
  expect(cycle?.state).toBe("recovered");
  expect(cycle?.nextAttemptAt).toBeNull();
  expect(cycle?.closedAt).not.toBeNull();
  expect((await profileRow(sub.id))?.status).toBe("active");
  // Recovery writes no letter of its own — the payment route already sent
  // the receipt — and no journal entry: the payment's Dr cash / Cr AR was
  // the financial event, and it left the trial balance at zero.
  expect(outbox).toHaveLength(0);
  expect(await trialBalance()).toBe(0);
});

test("exhausting the schedule sends the final notice and parks the subscription", async () => {
  await quiet();
  const start = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, start));
  await runDunning(start, mailer); // notice
  await runDunning(daysOn(3, start), mailer); // retry
  await runDunning(daysOn(7, start), mailer); // retry

  outbox.length = 0;
  const tally = await runDunning(daysOn(14, start), mailer);
  expect(tally.exhausted).toBe(1);

  const cycle = await cycleFor(sub.id);
  expect(cycle?.state).toBe("exhausted");
  expect(cycle?.nextAttemptAt).toBeNull();
  expect(cycle?.attempts.map((a) => a.kind)).toEqual([
    "notice",
    "retry",
    "retry",
    "final",
  ]);
  expect(outbox).toHaveLength(1);
  expect(outbox[0]?.subject).toContain("Final notice");

  // Parked: no further periods are billed until somebody revives it. This is
  // the "park a failing profile after N attempts" safety — the scheduler
  // only ever bills active profiles.
  const profile = await profileRow(sub.id);
  expect(profile?.status).toBe("unpaid");
  expect(profile?.active).toBe(false);

  // And the whole story left the ledger balanced: the invoice is still owed
  // (Dr AR / Cr income stands), and no dunning step posted anything.
  expect(await trialBalance()).toBe(0);
});

test("a customer with no email address gets no letter, and the cycle says so", async () => {
  const now = businessMorning();
  const [silent] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: "No Address Ltd", email: null })
    .returning();
  if (!silent) throw new Error("could not create contact");
  const sub = await makeSubscription(silent.id);
  // The period row ties to the profile; the invoice's own contact does not
  // matter to the letter — the profile's does, and it has no address.
  await billed(sub.id, daysAgo(4, now));

  outbox.length = 0;
  await runDunning(now, mailer);

  const cycle = await cycleFor(sub.id);
  expect(cycle?.state).toBe("collecting");
  expect(cycle?.attempts[0]?.emailed).toBe(false);
  expect(outbox.filter((m) => m.to !== "billing@kettle.test")).toHaveLength(0);
});

test("the dunning screen lists the trouble, org-scoped, with the balance owed", async () => {
  const foreignOrg = await makeOrganization(`foreign-${suffix}`);
  // Dropped however the test ends: a failure part-way left this business in
  // the shared test database, and every later commit's leftover check failed.
  try {
    await db.insert(dunningCycles).values({
      organizationId: foreignOrg,
      profileId: crypto.randomUUID(),
      invoiceId: crypto.randomUUID(),
      state: "collecting",
      attempts: [],
    });

    const res = await app.request(
      "http://localhost/api/subscriptions/dunning?page=1&perPage=50",
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dunning: {
        state: string;
        balanceDueCents: number;
        attempts: unknown[];
        customerName: string | null;
      }[];
      total: number;
    };
    expect(body.total).toBeGreaterThanOrEqual(3);
    expect(body.dunning.length).toBe(body.total);
    // the recovered one owes nothing; the collecting ones owe the invoice
    const owed = body.dunning.map((d) => d.balanceDueCents);
    expect(owed).toContain(0);
    expect(owed).toContain(2_500);
    // nothing from the other business
    for (const row of body.dunning) {
      expect(
        row.customerName === "Kettle & Sons" ||
          row.customerName === "No Address Ltd",
      ).toBe(true);
    }

    // and the state filter narrows
    const exhausted = await app.request(
      "http://localhost/api/subscriptions/dunning?state=exhausted&page=1&perPage=50",
      { headers },
    );
    const narrowed = (await exhausted.json()) as {
      dunning: { state: string }[];
    };
    expect(narrowed.dunning.length).toBeGreaterThanOrEqual(1);
    for (const row of narrowed.dunning) expect(row.state).toBe("exhausted");
  } finally {
    await db
      .delete(dunningCycles)
      .where(eq(dunningCycles.organizationId, foreignOrg));
    await dropOrganization(foreignOrg);
  }
});

test("the cadence is a setting, and a nonsense schedule is refused", async () => {
  const bad = await app.request(
    "http://localhost/api/subscriptions/dunning/settings",
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ startAfterDays: 3, retryDays: [7, 3] }),
    },
  );
  expect(bad.status).toBe(400);

  const good = await app.request(
    "http://localhost/api/subscriptions/dunning/settings",
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ startAfterDays: 1, retryDays: [1, 2] }),
    },
  );
  expect(good.status).toBe(200);

  // The tighter cadence is what now runs: unpaid after 1 day opens a cycle,
  // and the whole schedule exhausts on day 2.
  const start = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(2, start));
  await runDunning(start, mailer);
  expect((await cycleFor(sub.id))?.state).toBe("collecting");
  await runDunning(daysOn(1, start), mailer); // retry
  await runDunning(daysOn(2, start), mailer); // final
  expect((await cycleFor(sub.id))?.state).toBe("exhausted");

  // back to the defaults for the tests that follow
  await db
    .delete(dunningSettings)
    .where(eq(dunningSettings.organizationId, orgId));
});

test("chasing by hand sends a letter now but never burns the schedule", async () => {
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, now));
  await runDunning(now, mailer);

  const before = await cycleFor(sub.id);
  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}/dunning/retry`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { outcome: string };
  expect(body.outcome).toBe("reminded");

  const after = await cycleFor(sub.id);
  expect(after?.attempts).toHaveLength((before?.attempts.length ?? 0) + 1);
  expect(after?.attempts.at(-1)?.kind).toBe("manual");
  // the scheduled clock has not moved
  expect(after?.nextAttemptAt?.getTime()).toBe(
    before?.nextAttemptAt?.getTime(),
  );
});

test("ten presses of chase at once record every letter they send", async () => {
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, now));
  await runDunning(now, mailer);
  const before = await cycleFor(sub.id);

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      app.request(
        `http://localhost/api/subscriptions/${sub.id}/dunning/retry`,
        { method: "POST", headers },
      ),
    ),
  );
  /*
   * A press that arrives after another has finished is a fresh chase, which is
   * allowed; one that overlaps is refused. Either way every 200 is one
   * recorded attempt — before, overlapping presses each sent a letter and all
   * but one of their records were overwritten.
   */
  const ok = results.filter((r) => r.status === 200).length;
  expect(ok).toBeGreaterThanOrEqual(1);
  expect(results.filter((r) => r.status === 409)).toHaveLength(10 - ok);
  const after = await cycleFor(sub.id);
  expect(after?.attempts).toHaveLength((before?.attempts.length ?? 0) + ok);
  expect(after?.attempts.at(-1)?.kind).toBe("manual");
});

test("ten rounds at once on a retry's day send its letter once", async () => {
  await quiet();
  const start = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, start));
  await runDunning(start, mailer);
  outbox.length = 0;

  await Promise.all(
    Array.from({ length: 10 }, () => runDunning(daysOn(3, start), mailer)),
  );
  const cycle = await cycleFor(sub.id);
  expect(cycle?.attempts).toHaveLength(2);
  expect(cycle?.attempts[1]).toMatchObject({ kind: "retry", emailed: true });
  expect(outbox.filter((m) => m.to === outbox[0]?.to)).toHaveLength(1);
});

test("the same button revives a parked subscription once its invoice is settled", async () => {
  const start = businessMorning();
  const sub = await makeSubscription();
  const invoiceId = await billed(sub.id, daysAgo(4, start));
  await runDunning(start, mailer);
  await runDunning(daysOn(3, start), mailer);
  await runDunning(daysOn(7, start), mailer);
  await runDunning(daysOn(14, start), mailer);
  expect((await profileRow(sub.id))?.active).toBe(false);

  await paid(invoiceId, 2_500);
  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}/dunning/retry`,
    { method: "POST", headers },
  );
  const body = (await res.json()) as { outcome: string };
  expect(body.outcome).toBe("recovered");

  const profile = await profileRow(sub.id);
  expect(profile?.status).toBe("active");
  expect(profile?.active).toBe(true);
  /*
   * Picked up from today, not from the parked weeks — and *today*, not this
   * instant.
   *
   * `nextRunAt` holds a day: every other writer puts midnight there, the
   * billing run reads it as a day and a screen prints it as a date. This used
   * to assert it was at or after the moment the test started, which passed on a
   * write of `now` and left one profile carrying 14:07 for ever after.
   */
  const today = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()),
  ).getTime();
  expect(profile?.nextRunAt.getTime()).toBeGreaterThanOrEqual(today);
  expect(profile?.nextRunAt.getTime()).toBeLessThan(today + 86_400_000);
  expect((await cycleFor(sub.id))?.state).toBe("recovered");
  expect(await trialBalance()).toBe(0);
});

test("a subscription cancelled mid-cycle ends the cycle as a cancellation", async () => {
  await quiet();
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, now));
  await runDunning(now, mailer);

  const res = await app.request(
    `http://localhost/api/subscriptions/${sub.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ action: "cancel", immediately: true }),
    },
  );
  expect(res.status).toBe(200);

  outbox.length = 0;
  await runDunning(daysOn(3, now), mailer);
  expect((await cycleFor(sub.id))?.state).toBe("cancelled");
  // and nobody writes a "come back" letter to somebody who has left
  expect(outbox).toHaveLength(0);
});

/*
 * A voided invoice is not chased.
 *
 * Opening a cycle asked whether the invoice was still open; every retry after
 * it did not, so a bill the business voided went on being charged to the card
 * and written about. The trash is the same withdrawal.
 */
test("an invoice voided or trashed mid-cycle ends the cycle and is not chased", async () => {
  for (const withdraw of [
    { status: "void" },
    { deletedAt: new Date() },
  ] as const) {
    await quiet();
    const now = businessMorning();
    const sub = await makeSubscription();
    const invoiceId = await billed(sub.id, daysAgo(4, now));
    await runDunning(now, mailer);
    expect((await cycleFor(sub.id))?.state).toBe("collecting");

    await db
      .update(schema.invoices)
      .set(withdraw)
      .where(eq(schema.invoices.id, invoiceId));

    outbox.length = 0;
    // Nor by hand.
    expect(await manualAttempt(orgId, sub.id, mailer, now)).toHaveProperty(
      "error",
    );
    await runDunning(daysOn(3, now), mailer);
    expect(
      (await cycleFor(sub.id))?.state,
      `still chasing an invoice withdrawn by ${Object.keys(withdraw)[0]}`,
    ).toBe("cancelled");
    expect(outbox).toHaveLength(0);
  }
});

test("one cycle per invoice, however often the job replays", async () => {
  const now = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, now));
  await runDunning(now, mailer);
  await runDunning(now, mailer);
  await runDunning(now, mailer);

  const cycles = await db
    .select()
    .from(dunningCycles)
    .where(eq(dunningCycles.profileId, sub.id));
  expect(cycles).toHaveLength(1);
  expect(cycles[0]?.attempts).toHaveLength(1);
});

/**
 * Pausing stops billing. It did not stop the collection cycle.
 *
 * A cycle already running went on asking the card again on its retry days —
 * the one thing `runAutopay` refuses to do to anything that is not active or
 * trialing — went on writing to the customer, and, if the money then arrived,
 * `recover` set the subscription back to `active` with the flag on. A
 * business that paused a subscriber mid-dispute found them charged, chased
 * and un-paused by a job that ran at eight in the morning.
 */
test("a paused subscription is left alone by the cycle, and paying does not restart it", async () => {
  await quiet();
  const start = businessMorning();
  const sub = await makeSubscription();
  const invoiceId = await billed(sub.id, daysAgo(4, start));
  await runDunning(start, mailer);
  expect((await profileRow(sub.id))?.status).toBe("past_due");

  const paused = await app.request(
    `http://localhost/api/subscriptions/${sub.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ action: "pause" }) },
  );
  expect(paused.status).toBe(200);
  expect((await profileRow(sub.id))?.status).toBe("paused");

  // The first retry day comes and goes with nothing asked of them.
  outbox.length = 0;
  const tally = await runDunning(daysOn(3, start), mailer);
  expect(tally.attempted).toBe(0);
  expect(outbox).toHaveLength(0);
  expect((await cycleFor(sub.id))?.attempts).toHaveLength(1);

  // The debt is settled anyway. The cycle closes; the pause stands.
  await paid(invoiceId, 2_500);
  await runDunning(daysOn(4, start), mailer);
  const profile = await profileRow(sub.id);
  expect(profile?.status).toBe("paused");
  expect(profile?.active).toBe(false);
  await quiet();
});

/**
 * The letters quoted the invoice's total, not what was still owed on it.
 *
 * A subscription invoice is partly paid more often than it looks: held credit
 * from a downgrade is spent against it before any card is touched, and a
 * customer can pay part of it from their portal. Both leave the invoice
 * `partial` and still chased — and the letter then asked for money the
 * customer had already sent, over a pay link that would only take the
 * balance. The figure shown has to be the figure owed.
 */
test("a letter asks for what is still owed, not the whole invoice", async () => {
  await quiet();
  const start = businessMorning();
  const sub = await makeSubscription();
  const invoiceId = await billed(sub.id, daysAgo(4, start));

  // Ten of the twenty-five already in, the way held credit lands on one.
  const [payment] = await db
    .insert(schema.payments)
    .values({ organizationId: orgId, invoiceId, amountCents: 1_000 })
    .returning();
  const [cash, ar] = await Promise.all([
    ensureAccount(orgId, CORE_ACCOUNTS.cash),
    ensureAccount(orgId, CORE_ACCOUNTS.accountsReceivable),
  ]);
  await postJournalEntry(orgId, "Part payment", `payment:${payment?.id}`, [
    { accountId: cash, debitCents: 1_000 },
    { accountId: ar, creditCents: 1_000 },
  ]);
  await db
    .update(schema.invoices)
    .set({ status: "partial" })
    .where(eq(schema.invoices.id, invoiceId));

  outbox.length = 0;
  await runDunning(start, mailer);
  expect(outbox).toHaveLength(1);
  expect(outbox[0]?.html).toContain("15.00");
  expect(outbox[0]?.html).not.toContain("25.00");
  await quiet();
});

/**
 * A letter about money goes out in the morning where the business is.
 *
 * The round ran at eight o'clock **UTC** — two in the morning in Denver — and
 * every letter it sends asks somebody else's customer for money under the
 * business's name. A retry's own due date carries the hour the cycle started,
 * which is the billing run's hour rather than anybody's working day, so the cron
 * was what decided when the letter actually left.
 *
 * The gate sits after the due check and before the attempt: a recovered debt and
 * a cancelled subscription still settle at any hour, and only the letter and the
 * card wait for the morning.
 */
test("a retry waits for the morning where the business is", async () => {
  const start = businessMorning();
  const sub = await makeSubscription();
  await billed(sub.id, daysAgo(4, start));

  await db
    .update(schema.organizations)
    .set({ timezone: "America/Denver" })
    .where(eq(schema.organizations.id, orgId));

  try {
    const atNight = new Date(start);
    // 08:00 UTC is one or two in the morning in Denver — the hour this ran at
    // for its whole life.
    atNight.setUTCHours(8, 0, 0, 0);
    const quiet = await runDunning(atNight, mailer);
    expect(
      quiet.opened + quiet.attempted,
      "a letter went out in the middle of the night where the business is",
    ).toBe(0);

    const atWork = new Date(start);
    atWork.setUTCHours(16, 0, 0, 0);
    const chased = await runDunning(atWork, mailer);
    expect(chased.opened + chased.attempted).toBeGreaterThan(0);
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
  }
});
