import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { SentrelloModule } from "@sentrello/module-sdk";
import {
  createModuleApp,
  registerForTest,
  secrets,
} from "@sentrello/module-sdk";
import { settleOutstanding, validRouting } from "./bank-payments";
import proAccounting from "./index";

/**
 * The one thing in the product that cannot be taken back.
 *
 * Everything else here can be corrected: a wrong entry is reversed, a wrong
 * rule undone, a wrong reconciliation abandoned. Money that has left the bank
 * has left the bank — so what is tested is not that a payment can be sent, but
 * that one cannot be sent twice, cannot be sent by somebody who only keeps the
 * books, and never reaches the ledger unless the bank accepted it.
 */
const suffix = crypto.randomUUID().slice(0, 8);

/**
 * The other business these tests intrude on, which has to be a real one.
 *
 * Each of them proves the same thing — that an id belonging to somebody
 * else is refused — by planting a row under a foreign organization and
 * watching the route turn it down. Since 2026-09-27 every business table
 * has a foreign key to `organizations`, so the planting itself fails
 * unless that organization exists, and the test then fails for a reason
 * that has nothing to do with what it asserts.
 *
 * Made once per file and taken away at the end; the cascade removes
 * whatever was planted under it.
 */
const intruderTarget = `intruder-target-${suffix}`;
beforeAll(async () => {
  await makeOrganization(intruderTarget);
});
afterAll(async () => {
  await dropOrganization(intruderTarget);
});

/**
 * The real Free half beside the bundle, the way an instance runs them.
 *
 * `/api/accounts` is where a test gets an account to post against, and it is
 * the Free half's — so both register on one app, exactly as the host loads
 * them. `money` is imported by path from the sibling checkout rather than
 * statically: a static import across the repository boundary pulls Core into
 * this build's project references, and `tsc -b` starts writing build output
 * into Core's source tree.
 */
const app = createModuleApp();

let headers: Headers;
let orgId: string;
let cash = "";
let connectionId = "";
let payeeId = "";
/** The second business, cleaned up whatever happens. */
let otherOrgId: string | null = null;

const realFetch = globalThis.fetch;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

/** Stands in for the bank, so nothing here moves any money. */
function stub(reply: (path: string) => unknown, status = 200) {
  process.env.PLAID_API_BASE = "https://plaid.test";
  globalThis.fetch = (async (url: string | URL | Request) =>
    new Response(JSON.stringify(reply(new URL(String(url)).pathname)), {
      status,
    })) as typeof fetch;
}

const ACCEPTED = (path: string) =>
  path.includes("/transfer/authorization/create")
    ? { authorization: { id: "auth-1", decision: "approved" } }
    : path.includes("/transfer/recurring/create")
      ? {
          recurring_transfer: {
            recurring_transfer_id: "rec-1",
            status: "active",
          },
        }
      : {
          transfer: {
            id: "tr-1",
            status: "pending",
            expected_settlement_date: "2026-09-10",
          },
        };

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

const pay = (body: Record<string, unknown>) =>
  post("/api/bank-payments", {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    fromLedgerAccountId: cash,
    amountCents: 25_000,
    description: "Invoice 44",
    idempotencyKey: crypto.randomUUID(),
    ...body,
  });

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `pay-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Pay ${suffix}`, slug: `pay-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  cash = await account("1000", "Current account", "asset");

  await db.insert(schema.bankProviderAccounts).values({
    organizationId: orgId,
    provider: "plaid",
    clientId: "client",
    secret: secrets.seal("secret"),
    testMode: true,
  });
  const [connection] = await db
    .insert(schema.bankConnections)
    .values({
      organizationId: orgId,
      provider: "plaid",
      institutionName: "Test Bank",
      accessToken: secrets.seal("access-token"),
      testMode: true,
    })
    .returning();
  if (!connection) throw new Error("no connection");
  connectionId = connection.id;

  const made = await post("/api/payees", {
    name: "Sam the joiner",
    accountNumber: "000123456789",
    // A real routing number, check digit and all.
    routingNumber: "021000021",
  });
  const { payee } = (await made.json()) as { payee: { id: string } };
  payeeId = payee.id;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env.PLAID_API_BASE = undefined;
});

afterAll(async () => {
  if (otherOrgId) {
    for (const t of [schema.payees, schema.securityEvents]) {
      await db.delete(t).where(eq(t.organizationId, otherOrgId));
    }
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, otherOrgId));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, otherOrgId));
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
  await db
    .delete(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, orgId));
  for (const t of [
    schema.bankPaymentSchedules,
    schema.bankPayments,
    schema.billPayments,
    schema.bills,
    schema.payees,
    schema.bankConnections,
    schema.bankProviderAccounts,
    schema.journalEntries,
    schema.accounts,
    schema.securityEvents,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

/**
 * An account number is enough on its own to take money out of an account.
 *
 * Sealed at rest and never in any response — the same rule as a provider
 * secret, for the same reason.
 */
test("a payee's bank details never come back out", async () => {
  const listed = await req("/api/payees");
  // Cloned before the body is read: a response can only be consumed once.
  const body = (await listed.clone().json()) as {
    payees: Record<string, unknown>[];
  };
  const text = await listed.text();
  expect(text).not.toContain("000123456789");
  expect(text).not.toContain("021000021");
  expect(text).toContain("6789");

  /**
   * And the sealed value does not come out either.
   *
   * Checking only for the plaintext passes for a response handing back the
   * ciphertext, which is a secret leaving the database on every page load and
   * needing only the key to read. The field is not there at all.
   */
  for (const row of body.payees) {
    expect("accountNumber" in row).toBe(false);
    expect("routingNumber" in row).toBe(false);
  }

  const [row] = await db
    .select()
    .from(schema.payees)
    .where(eq(schema.payees.id, payeeId))
    .limit(1);
  expect(row?.accountNumber).not.toContain("000123456789");
  expect(secrets.open(row?.accountNumber ?? "")).toBe("000123456789");
});

/**
 * The check digit, which catches most single mistyped digits.
 *
 * The difference between a supplier being paid and money going somewhere
 * nobody can get it back from.
 */
test("a routing number that does not check out is refused", () => {
  expect(validRouting("021000021")).toBe(true);
  // One digit changed.
  expect(validRouting("021000022")).toBe(false);
  expect(validRouting("12345")).toBe(false);
});

test("a bad routing number never becomes a payee", async () => {
  const res = await post("/api/payees", {
    name: "Typo",
    accountNumber: "12345678",
    routingNumber: "021000022",
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "does not check out",
  );
});

/**
 * Sent once, and the books follow.
 *
 * The entry is posted after the bank accepted, from what it said — books that
 * record a payment the bank refused disagree with the statement for ever.
 */
test("a payment is sent, recorded, and posted to the books", async () => {
  stub(ACCEPTED);
  const res = await pay({});
  expect(res.status).toBe(201);
  const { payment } = (await res.json()) as {
    payment: { id: string; status: string; providerReference: string | null };
  };
  expect(payment.status).toBe("pending");
  expect(payment.providerReference).toBe("tr-1");

  const [row] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  expect(row?.entryId).toBeTruthy();

  const lines = await db
    .select()
    .from(schema.journalLines)
    .where(eq(schema.journalLines.entryId, row?.entryId ?? ""));
  // Money out of the bank, and something on the other side.
  expect(lines.find((l) => l.accountId === cash)?.creditCents).toBe(25_000);
});

/**
 * One press is one payment.
 *
 * The failure this prevents is a supplier paid twice because a button was
 * slow, and it is not recoverable by pressing anything else.
 */
test("the same key twice sends one payment", async () => {
  stub(ACCEPTED);
  const key = crypto.randomUUID();
  const first = await pay({ idempotencyKey: key });
  expect(first.status).toBe(201);

  const second = await pay({ idempotencyKey: key });
  const body = (await second.json()) as { repeated?: boolean };
  expect(body.repeated).toBe(true);

  const rows = await db
    .select()
    .from(schema.bankPayments)
    .where(
      and(
        eq(schema.bankPayments.organizationId, orgId),
        eq(schema.bankPayments.idempotencyKey, key),
      ),
    );
  expect(rows).toHaveLength(1);
});

test("a payment with no key is refused", async () => {
  stub(ACCEPTED);
  const res = await pay({ idempotencyKey: "" });
  expect(res.status).toBe(400);
});

/**
 * A bank that refuses says why, and nothing reaches the books.
 *
 * "Insufficient funds" is something a person can act on. "Payment failed" is
 * not, and an entry posted anyway is a bank balance that is wrong until
 * somebody reconciles.
 */
test("a refused payment is recorded as failed and posts nothing", async () => {
  stub(
    () => ({
      error_message: "insufficient funds in the account",
      error_code: "INSUFFICIENT_FUNDS",
    }),
    400,
  );

  const before = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));

  const res = await pay({});
  expect(res.status).toBe(502);
  const said = (await res.json()) as { error: string; paymentId: string };
  expect(said.error).toContain("insufficient funds");

  const [row] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, said.paymentId))
    .limit(1);
  expect(row?.status).toBe("failed");
  // Written down rather than lost, so a payment nobody can account for cannot
  // happen even when the provider answers and this process dies.
  expect(row?.lastError).toContain("insufficient funds");
  expect(row?.entryId).toBeNull();

  const after = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  expect(after.length).toBe(before.length);
});

/**
 * A real payee, belonging to somebody else.
 *
 * An id that exists nowhere answers 404 whether the route is scoped or not.
 * This one exists — and paying it would send this business's money to another
 * business's supplier, which is the worst thing in this file.
 */
test("a payee that is not this business's cannot be paid", async () => {
  const other = await auth.api.createOrganization({
    body: { name: `Other ${suffix}`, slug: `other-pay-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  otherOrgId = other.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [theirs] = await db
    .insert(schema.payees)
    .values({
      organizationId: other.id,
      name: "Their supplier",
      kind: "business",
      accountNumber: secrets.seal("999888777"),
      routingNumber: secrets.seal("021000021"),
      accountLast4: "8777",
    })
    .returning();
  if (!theirs) throw new Error("their payee was not written");

  stub(ACCEPTED);
  const res = await pay({ payeeId: theirs.id });
  expect(res.status).toBe(404);

  // And nothing was written against them.
  const sent = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.payeeId, theirs.id));
  expect(sent).toHaveLength(0);
});

/**
 * A provider that accepts nothing posts nothing.
 *
 * The books follow the money: an entry written for a payment the bank
 * cancelled is a bank balance that is wrong until somebody reconciles, and the
 * reconciliation is where it is found rather than here.
 */
test("a payment the provider cancelled never reaches the books", async () => {
  stub((path) =>
    path.includes("/transfer/authorization/create")
      ? { authorization: { id: "auth-2", decision: "approved" } }
      : {
          transfer: {
            id: "tr-cancelled",
            status: "cancelled",
            expected_settlement_date: null,
          },
        },
  );

  const res = await pay({ description: "Cancelled one" });
  expect(res.status).toBe(201);
  const { payment } = (await res.json()) as { payment: { id: string } };

  const [row] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  expect(row?.status).toBe("cancelled");
  expect(row?.entryId).toBeNull();
});

/**
 * The books are caught up, once.
 *
 * A process that dies between the bank saying yes and the entry being written
 * leaves money gone and nothing in the ledger. The job finds those — and must
 * not post a second entry for one it already did, which would take the bank
 * balance down twice.
 */
test("a payment that never reached the books is caught up, and only once", async () => {
  stub(ACCEPTED);
  const res = await pay({ description: "Interrupted" });
  const { payment } = (await res.json()) as { payment: { id: string } };

  // As if the process had died between the bank saying yes and the entry
  // being written: the entry is taken away and the link with it.
  const [before] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  if (!before?.entryId) throw new Error("expected an entry to remove");
  await db
    .delete(schema.journalLines)
    .where(eq(schema.journalLines.entryId, before.entryId));
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.id, before.entryId));
  await db
    .update(schema.bankPayments)
    .set({ entryId: null })
    .where(eq(schema.bankPayments.id, payment.id));

  // Says what it posted, without a second read per payment to find out.
  expect(await settleOutstanding()).toBeGreaterThanOrEqual(1);
  const [caught] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  expect(caught?.entryId).toBeTruthy();

  const entriesAfterFirst = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `bank-payment:${payment.id}`));

  await settleOutstanding();
  const entriesAfterSecond = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `bank-payment:${payment.id}`));
  // Running it again writes nothing: a second entry would take the bank
  // balance down twice for one payment.
  expect(entriesAfterSecond.length).toBe(entriesAfterFirst.length);
});

/**
 * And a failed one is never caught up either.
 *
 * The job sweeps everything with no entry, and a refused payment has no entry
 * for exactly the right reason.
 */
test("a failed payment is not posted by the catch-up either", async () => {
  stub(
    () => ({ error_message: "account closed", error_code: "ACCOUNT_CLOSED" }),
    400,
  );
  const res = await pay({ description: "Refused" });
  const { paymentId } = (await res.json()) as { paymentId: string };

  await settleOutstanding();

  const [row] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, paymentId))
    .limit(1);
  expect(row?.entryId).toBeNull();
});

/**
 * Nor one the bank has not answered yet.
 *
 * The route writes the row as a draft and only then asks the bank. A sweep
 * arriving in between used to book it, and a refusal after that left the entry
 * standing for money that never left.
 */
test("a payment still waiting on the bank is not posted by the catch-up", async () => {
  stub(ACCEPTED);
  const res = await pay({ description: "Not answered yet" });
  const { payment } = (await res.json()) as { payment: { id: string } };

  // Put back to the moment before the bank answered: a draft, no entry.
  const [before] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  if (!before?.entryId) throw new Error("expected an entry to remove");
  await db
    .delete(schema.journalLines)
    .where(eq(schema.journalLines.entryId, before.entryId));
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.id, before.entryId));
  await db
    .update(schema.bankPayments)
    .set({ entryId: null, status: "draft" })
    .where(eq(schema.bankPayments.id, payment.id));

  await settleOutstanding();

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `bank-payment:${payment.id}`));
  expect(entries).toEqual([]);
});

test("a bank that is not this business's cannot send money", async () => {
  stub(ACCEPTED);
  const res = await pay({ connectionId: crypto.randomUUID() });
  expect(res.status).toBe(404);
});

test("a payment of nothing, or of a fraction, is refused", async () => {
  stub(ACCEPTED);
  expect((await pay({ amountCents: 0 })).status).toBe(400);
  expect((await pay({ amountCents: 12.5 })).status).toBe(400);
  expect((await pay({ amountCents: -100 })).status).toBe(400);
});

/**
 * A repeating payment is scheduled at the bank, never here.
 *
 * A product that ran its own timer would be a business's rent depending on our
 * server being awake at the right minute.
 */
test("a repeating payment is set up at the provider", async () => {
  stub(ACCEPTED);
  const res = await post("/api/bank-payments/recurring", {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    fromLedgerAccountId: cash,
    amountCents: 5_000,
    description: "The ISP",
    every: "month",
    startsOn: "2026-10-01T00:00:00Z",
  });
  expect(res.status).toBe(201);
  const { schedule } = (await res.json()) as {
    schedule: { id: string; providerReference: string | null; active: boolean };
  };
  expect(schedule.providerReference).toBe("rec-1");
  expect(schedule.active).toBe(true);

  const stopped = await post(
    `/api/bank-payments/recurring/${schedule.id}/stop`,
    {},
  );
  expect(stopped.status).toBe(200);
  // Said plainly: the arrangement lives at the bank, and claiming otherwise
  // would have somebody discover a payment they thought was cancelled.
  expect(((await stopped.json()) as { note: string }).note).toContain("bank");
});

/**
 * Pressed twice, it is one standing instruction at the bank, not two.
 *
 * The single payment has had a key since it shipped. This had nothing: two
 * presses, or a browser resending a request that timed out, set up two
 * arrangements at the provider, and the payee was paid twice every month
 * until somebody read the statement.
 */
test("a repeating payment pressed twice is set up at the bank once", async () => {
  let created = 0;
  process.env.PLAID_API_BASE = "https://plaid.test";
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("/transfer/recurring/create")) {
      created += 1;
      // Slow enough that the second press arrives while the first is out.
      await Bun.sleep(50);
    }
    return new Response(JSON.stringify(ACCEPTED(path)), { status: 200 });
  }) as typeof fetch;

  const body = {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    fromLedgerAccountId: cash,
    amountCents: 7_123,
    description: "The landlord",
    every: "month",
    startsOn: "2026-11-01T00:00:00Z",
  };
  const answers = await Promise.all([
    post("/api/bank-payments/recurring", body),
    post("/api/bank-payments/recurring", body),
  ]);
  expect(answers.map((res) => res.status).sort()).toEqual([200, 201]);
  expect(created).toBe(1);

  const live = await db
    .select()
    .from(schema.bankPaymentSchedules)
    .where(
      and(
        eq(schema.bankPaymentSchedules.organizationId, orgId),
        eq(schema.bankPaymentSchedules.amountCents, 7_123),
        eq(schema.bankPaymentSchedules.active, true),
      ),
    );
  expect(live).toHaveLength(1);
  expect(live[0]?.providerReference).toBe("rec-1");
});

/**
 * A repeat is a request arriving again, not any instruction alike: a business
 * may mean a second identical standing payment, so one set up a while ago
 * does not swallow the next.
 */
test("the same repeating payment asked for later is set up again", async () => {
  let created = 0;
  process.env.PLAID_API_BASE = "https://plaid.test";
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("/transfer/recurring/create")) created += 1;
    return new Response(JSON.stringify(ACCEPTED(path)), { status: 200 });
  }) as typeof fetch;

  const body = {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    fromLedgerAccountId: cash,
    amountCents: 7_321,
    description: "A second unit",
    every: "month",
    startsOn: "2026-11-01T00:00:00Z",
  };
  expect((await post("/api/bank-payments/recurring", body)).status).toBe(201);
  await db
    .update(schema.bankPaymentSchedules)
    .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
    .where(
      and(
        eq(schema.bankPaymentSchedules.organizationId, orgId),
        eq(schema.bankPaymentSchedules.amountCents, 7_321),
      ),
    );
  expect((await post("/api/bank-payments/recurring", body)).status).toBe(201);
  expect(created).toBe(2);
});

test("a repeating payment the bank refused can be set up again", async () => {
  let created = 0;
  process.env.PLAID_API_BASE = "https://plaid.test";
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("/transfer/recurring/create")) {
      created += 1;
      if (created === 1) {
        return new Response(
          JSON.stringify({ error_message: "the account is closed" }),
          { status: 400 },
        );
      }
    }
    return new Response(JSON.stringify(ACCEPTED(path)), { status: 200 });
  }) as typeof fetch;

  const body = {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    amountCents: 7_456,
    every: "month",
    startsOn: "2026-11-01T00:00:00Z",
  };
  const refused = await post("/api/bank-payments/recurring", body);
  expect(refused.status).toBe(502);
  const again = await post("/api/bank-payments/recurring", body);
  expect(again.status).toBe(201);
  expect(created).toBe(2);
});

test("a repeating payment that ends before it begins is refused", async () => {
  stub(ACCEPTED);
  const res = await post("/api/bank-payments/recurring", {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    amountCents: 5_000,
    every: "month",
    startsOn: "2026-10-01T00:00:00Z",
    endsOn: "2026-09-01T00:00:00Z",
  });
  expect(res.status).toBe(400);
});

test("a schedule of some other frequency is refused", async () => {
  stub(ACCEPTED);
  const res = await post("/api/bank-payments/recurring", {
    payeeId,
    connectionId,
    fromAccountReference: "acct-1",
    amountCents: 5_000,
    every: "fortnight",
    startsOn: "2026-10-01T00:00:00Z",
  });
  expect(res.status).toBe(400);
});

/**
 * Sending money is not keeping the books.
 *
 * A bookkeeper reconciles and categorises all day and never needs to move a
 * penny. The two being one permission is how a compromised bookkeeping login
 * becomes a bank transfer.
 */
test("somebody who only keeps the books cannot send money", async () => {
  const theirEmail = `clerk-${suffix}@x.test`;
  const signUp = await signUpAsOwner({
    email: theirEmail,
    password: "correct-horse-battery-staple",
    name: "Bookkeeper",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("no cookie");
  const [them] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, theirEmail))
    .limit(1);
  if (!them) throw new Error("no user");

  await db.insert(schema.organizationRole).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    role: "bookkeeper",
    permission: JSON.stringify({
      bookkeeping: ["read", "create", "update"],
      payments: ["read"],
    }),
    createdAt: new Date(),
  });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: them.id,
    role: "bookkeeper",
    createdAt: new Date(),
  });

  const theirHeaders = new Headers({
    cookie,
    "content-type": "application/json",
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: theirHeaders,
  });

  stub(ACCEPTED);
  const res = await app.request("http://localhost/api/bank-payments", {
    method: "POST",
    headers: theirHeaders,
    body: JSON.stringify({
      payeeId,
      connectionId,
      fromAccountReference: "acct-1",
      amountCents: 100,
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  expect(res.status).toBe(403);

  // And they can still see what has been paid, which is their job.
  const seen = await app.request("http://localhost/api/bank-payments", {
    headers: theirHeaders,
  });
  expect(seen.status).toBe(200);

  await db.delete(schema.user).where(eq(schema.user.id, them.id));
});

test("sending money is written into the log", async () => {
  const events = await db
    .select()
    .from(schema.securityEvents)
    .where(eq(schema.securityEvents.organizationId, orgId));
  const actions = events.map((e) => e.action);
  expect(actions).toContain("payee.added");
  expect(actions).toContain("payment.sent");
  expect(actions).toContain("payment.scheduled");
  // Never the numbers themselves, only enough to recognise the payee.
  expect(JSON.stringify(events)).not.toContain("000123456789");
});

test("a payee can never link to another organization's contact", async () => {
  // The linked contact is who a payment claims to have paid. An unverified
  // id here pointed a payee at another business's book.
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: intruderTarget,
      name: "Their Supplier",
    })
    .returning();
  if (!stranger) throw new Error("could not create the foreign contact");

  const res = await post("/api/payees", {
    name: "Mole",
    accountNumber: "000123456789",
    routingNumber: "021000021",
    contactId: stranger.id,
  });
  expect(res.status).toBe(404);

  await db.delete(schema.contacts).where(eq(schema.contacts.id, stranger.id));
});

/**
 * Paying a bill from the bank actually pays the bill.
 *
 * Naming a bill made the entry debit Accounts Payable rather than an expense —
 * and then nothing was recorded against the bill itself. So the ledger said
 * the debt had been cleared while the bill screen, the bill list and the aged
 * payables report all still showed it outstanding, and a business chasing its
 * own payables would pay it a second time. The two halves of one fact, kept
 * in two places and allowed to disagree.
 */
test("a bank payment against a bill settles the bill", async () => {
  const draft = await post("/api/bills", {
    number: "PAY-FROM-BANK",
    lines: [{ description: "Supplies", unitPriceCents: 25_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  stub(ACCEPTED);
  const res = await pay({ billId: bill.id });
  expect(res.status).toBe(201);

  const detail = (await (
    await app.request(`http://localhost/api/bills/${bill.id}`, { headers })
  ).json()) as { bill: { status: string; balanceDue: number } };
  expect(detail.bill.balanceDue).toBe(0);
  expect(detail.bill.status).toBe("paid");
});

/**
 * A euro bill paid from the bank clears the payable it recorded, in dollars.
 *
 * The payment's amount went to the payable and the bank as it stood, so
 * 1,000 euros on a bill recorded at 1.1 took 1,000 dollars off a payable of
 * 1,100 and left 100 owing on a bill that read as paid.
 */
test("a bank payment of a foreign bill clears the payable in the books' currency", async () => {
  await post("/api/accounting/currencies", {
    code: "EUR",
    rateMicro: 1_100_000,
    asOf: "2024-01-01",
  });
  const draft = await post("/api/bills", {
    number: "PAY-EUR-FROM-BANK",
    currency: "EUR",
    billDate: "2024-02-01",
    lines: [{ description: "Translation", unitPriceCents: 100_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  // Labelled in any other currency, it is refused before anything is sent.
  stub(ACCEPTED);
  expect(
    (await pay({ billId: bill.id, amountCents: 100_000, currency: "USD" }))
      .status,
  ).toBe(400);

  const res = await pay({ billId: bill.id, amountCents: 100_000 });
  expect(res.status).toBe(201);
  const { payment } = (await res.json()) as {
    payment: { id: string; currency: string };
  };
  expect(payment.currency).toBe("EUR");

  const lines = await db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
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
        inArray(schema.journalEntries.source, [
          `bill:${bill.id}`,
          `bank-payment:${payment.id}`,
        ]),
      ),
    );
  const payable = lines
    .filter((l) => l.code === "2000")
    .reduce((s, l) => s + l.creditCents - l.debitCents, 0);
  expect(payable).toBe(0);
  expect(
    lines.some((l) => l.code === "1000" && l.creditCents === 110_000),
  ).toBe(true);
});

/**
 * A draft bill is not owed yet, so it cannot be paid from the bank.
 *
 * Naming one debited Accounts Payable for a debt that was never recorded —
 * the draft posts nothing until it is approved — so the payables account went
 * below nought and the bill's own expense was never booked. Refused before any
 * money is asked of the bank.
 */
test("a bank payment against a draft bill is refused, and sends nothing", async () => {
  const draft = await post("/api/bills", {
    number: "PAY-A-DRAFT",
    lines: [{ description: "Not approved", unitPriceCents: 9_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  stub(ACCEPTED);
  const res = await pay({ billId: bill.id });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain("approve");
});

/**
 * "Retired rather than deleted" has to mean something.
 *
 * It did not until 25 September. The row survived with the account number
 * sealed inside it, the list filtered retired ones out, and no route could
 * clear the date — so somebody who retired a supplier by mistake had to find
 * a bank statement and type the number in again. The promise was in the
 * code's own comment and nothing kept it.
 */
test("a retired payee is readable and can be put back", async () => {
  expect(
    (await req(`/api/payees/${payeeId}`, { method: "DELETE" })).status,
  ).toBe(200);

  // Gone from the list people use.
  const plain = (await (await req("/api/payees")).json()) as {
    payees: { id: string }[];
  };
  expect(plain.payees.some((p) => p.id === payeeId)).toBe(false);

  // Readable when asked for, and saying it is retired.
  const withRetired = (await (await req("/api/payees?archived=1")).json()) as {
    payees: { id: string; retired: boolean; accountLast4: string | null }[];
  };
  const found = withRetired.payees.find((p) => p.id === payeeId);
  expect(found?.retired).toBe(true);
  // The sealed number is still behind it, which is the whole point of a way back.
  expect(found?.accountLast4).toBe("6789");

  const back = await req(`/api/payees/${payeeId}`, {
    method: "PATCH",
    body: JSON.stringify({ archived: false }),
  });
  expect(back.status).toBe(200);

  const again = (await (await req("/api/payees")).json()) as {
    payees: { id: string }[];
  };
  expect(again.payees.some((p) => p.id === payeeId)).toBe(true);
});

/**
 * Ten catch-ups at once post a stranded payment once.
 *
 * The sweep and the sending route read `entryId` separately, so two of them
 * arriving together both saw none, both settled the bill and both posted.
 */
test("ten catch-ups at once post a stranded payment once", async () => {
  const draft = await post("/api/bills", {
    lines: [{ description: "Raced supplies", unitPriceCents: 25_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  stub(ACCEPTED);
  const res = await pay({ billId: bill.id });
  const { payment } = (await res.json()) as { payment: { id: string } };
  const [before] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id));
  if (!before?.entryId) throw new Error("expected an entry to remove");
  // The process died after the bank said yes: no entry, no bill payment.
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.id, before.entryId));
  await db
    .delete(schema.billPayments)
    .where(eq(schema.billPayments.billId, bill.id));
  await db
    .update(schema.bankPayments)
    .set({ entryId: null })
    .where(eq(schema.bankPayments.id, payment.id));

  await Promise.all(Array.from({ length: 10 }, () => settleOutstanding()));

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.source, `bank-payment:${payment.id}`));
  expect(entries.length).toBe(1);
  const settled = await db
    .select()
    .from(schema.billPayments)
    .where(eq(schema.billPayments.billId, bill.id));
  expect(settled.length).toBe(1);
}, 30_000);

/**
 * Ten payments of one bill under ten different keys, sent at once.
 *
 * The key stops one press being sent twice; it says nothing about two people
 * paying the same bill. Nothing asked what was left, so each sent the lot.
 */
test("ten payments of one bill at once send no more than it owes", async () => {
  const draft = await post("/api/bills", {
    lines: [{ description: "Raced invoice", unitPriceCents: 25_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  stub(ACCEPTED);
  const answers = await Promise.all(
    Array.from({ length: 10 }, () =>
      pay({ billId: bill.id, amountCents: 10_000 }),
    ),
  );
  expect(answers.filter((r) => r.status === 201)).toHaveLength(2);
  expect(answers.filter((r) => r.status === 409)).toHaveLength(8);

  const sent = await db
    .select({ amountCents: schema.bankPayments.amountCents })
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.billId, bill.id));
  expect(sent.reduce((s, p) => s + p.amountCents, 0)).toBeLessThanOrEqual(
    25_000,
  );
}, 30_000);

/**
 * A bill with a bank payment on its way cannot be voided, nor paid again.
 *
 * The void counted only what had settled, so it reversed the payable while
 * the bank still held the instruction; when the bank accepted, the posting
 * debited the payable a second time. A payment recorded by hand meanwhile
 * paid the bill twice. Both now wait for the bank's answer.
 */
test("a bill with a bank payment on its way is neither voided nor paid twice", async () => {
  const draft = await post("/api/bills", {
    number: "VOID-WHILE-SENDING",
    lines: [{ description: "Timber", unitPriceCents: 25_000 }],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };
  expect((await post(`/api/bills/${bill.id}/approve`, {})).status).toBe(200);

  stub(ACCEPTED);
  const res = await pay({ billId: bill.id, description: "On its way" });
  const { payment } = (await res.json()) as { payment: { id: string } };

  // Put back to the moment the bank accepted and nothing was booked yet.
  const [sent] = await db
    .select()
    .from(schema.bankPayments)
    .where(eq(schema.bankPayments.id, payment.id))
    .limit(1);
  if (!sent?.entryId) throw new Error("expected an entry to remove");
  await db
    .delete(schema.journalLines)
    .where(eq(schema.journalLines.entryId, sent.entryId));
  await db
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.id, sent.entryId));
  await db
    .delete(schema.billPayments)
    .where(eq(schema.billPayments.reference, `bank-payment:${payment.id}`));
  await db
    .update(schema.bankPayments)
    .set({ entryId: null, status: "pending" })
    .where(eq(schema.bankPayments.id, payment.id));
  await db
    .update(schema.bills)
    .set({ status: "open" })
    .where(eq(schema.bills.id, bill.id));

  const voided = await post(`/api/bills/${bill.id}/void`, {});
  expect(voided.status).toBe(409);
  expect(((await voided.json()) as { error: string }).error).toContain(
    "on its way",
  );
  const byHand = await post(`/api/bills/${bill.id}/payments`, {
    amountCents: 25_000,
    paidAt: "2026-09-10",
  });
  expect(byHand.status).toBe(400);

  await settleOutstanding();

  const detail = (await (
    await app.request(`http://localhost/api/bills/${bill.id}`, { headers })
  ).json()) as { bill: { status: string } };
  expect(detail.bill.status).toBe("paid");
});

/**
 * A payee is retired and restored here, and nothing else.
 *
 * A name or a number sent to this edit was answered 200 — and since a body
 * without `archived` reads as retire, it took the payee off the list as well.
 * Each is refused by name now, and the payee stays where it was.
 */
test("a payee's name and bank details are refused by name, and it stays on the list", async () => {
  for (const [field, value] of [
    ["name", "Somebody Else"],
    ["accountNumber", "000123456789"],
    ["routingNumber", "021000021"],
    ["accountLast4", "0000"],
    ["retired", false],
  ] as const) {
    const res = await req(`/api/payees/${payeeId}`, {
      method: "PATCH",
      body: JSON.stringify({ [field]: value }),
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const listed = (await (await req("/api/payees")).json()) as {
    payees: { id: string; name: string }[];
  };
  expect(listed.payees.some((p) => p.id === payeeId)).toBe(true);
});
