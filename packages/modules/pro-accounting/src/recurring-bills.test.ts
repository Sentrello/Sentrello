import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { ensureAccount } from "@sentrello/db/ledger";
import { registerForTest } from "@sentrello/module-sdk";
import proAccounting from "./index";
import { copyBill, runRecurringBills } from "./recurring-bills";

/**
 * Bills that arrive on a schedule, copied into a draft and never posted.
 *
 * These ran beside the rest of the accounting package before purchases and
 * recurring bills moved into this bundle; registering the bundle alone is
 * enough here — nothing in this file needs an account, only bills and their
 * schedules, both of which now live in this same package.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(proAccounting);

let orgId: string;
let headers: Headers;

beforeAll(async () => {
  const signUp = await signUpAsOwner({
    email: `recurring-bills-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: {
      name: `Recurring bills ${suffix}`,
      slug: `recurring-bills-${suffix}`,
    },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  const bills = await db
    .select({ id: schema.bills.id })
    .from(schema.bills)
    .where(eq(schema.bills.organizationId, orgId));
  if (bills.length > 0) {
    await db.delete(schema.billLines).where(
      inArray(
        schema.billLines.billId,
        bills.map((b) => b.id),
      ),
    );
  }
  for (const table of [
    schema.recurringBills,
    schema.bills,
    schema.journalEntries,
    schema.dimensions,
    schema.accounts,
    schema.contacts,
  ]) {
    await db.delete(table).where(eq(table.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

const get = async <T>(path: string): Promise<T> => {
  const res = await app.request(`http://localhost${path}`, { headers });
  return (await res.json()) as T;
};

/** Every posted line for this business, with the account code beside it. */
const journal = () =>
  db
    .select({
      code: schema.accounts.code,
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
      source: schema.journalEntries.source,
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
    .where(eq(schema.journalEntries.organizationId, orgId));

// ---------------------------------------------------------------------------
// Bills that arrive on a schedule
// ---------------------------------------------------------------------------

/**
 * A recurring bill produces a draft, never a posting.
 *
 * A bill is somebody else's claim: the figure often differs from last month's,
 * and posting a liability nobody has looked at is how a set of books fills up
 * with amounts the business never agreed to.
 */
test("a schedule copies its template into a draft and moves on", async () => {
  const created = await post("/api/bills", {
    number: "RENT-TEMPLATE",
    billDate: "2026-01-01",
    dueDate: "2026-01-15",
    lines: [{ description: "Monthly rent", unitPriceCents: 92_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };

  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-02-01",
    name: "Rent",
  });
  expect(scheduled.status).toBe(201);

  const before = (await get<{ bills: { id: string }[] }>("/api/bills")).bills
    .length;
  expect(await runRecurringBills(new Date("2026-02-02"))).toBe(1);

  const after = await get<{
    bills: {
      id: string;
      status: string;
      totalCents: number;
      dueDate: string | null;
    }[];
  }>("/api/bills");
  expect(after.bills.length).toBe(before + 1);

  const drafts = after.bills.filter((b) => b.status === "draft");
  expect(drafts.some((b) => b.totalCents === 92_000)).toBe(true);

  // nothing was posted for it
  const posted = (await journal()).filter((l) =>
    drafts.some((draft) => l.source === `bill:${draft.id}`),
  );
  expect(posted).toHaveLength(0);

  // and the schedule has moved to March, not February again
  const schedules = await get<{
    schedules: { nextRunAt: string; generatedCount: number }[];
  }>("/api/recurring-bills");
  const rent = schedules.schedules[0];
  expect(rent?.generatedCount).toBe(1);
  expect(new Date(rent?.nextRunAt as string).getUTCMonth()).toBe(2);

  // running again the same day produces nothing
  expect(await runRecurringBills(new Date("2026-02-02"))).toBe(0);
});

test("the due date keeps its distance rather than being copied", async () => {
  const bills = await get<{
    bills: {
      number: string | null;
      billDate: string;
      dueDate: string | null;
    }[];
  }>("/api/bills");
  const copy = bills.bills.find(
    (b) => b.number === "RENT-TEMPLATE" && b.billDate.startsWith("2026-02"),
  );
  // fourteen days after its own date, not the template's January date
  expect(copy?.dueDate?.startsWith("2026-02-15")).toBe(true);
});

test("a schedule past its end date stops rather than running for ever", async () => {
  const created = await post("/api/bills", {
    number: "ENDS",
    lines: [{ description: "Short-lived", unitPriceCents: 1_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-01-01",
    endsOn: "2026-01-15",
  });

  await runRecurringBills(new Date("2026-03-01"));
  const schedules = await get<{ schedules: { active: boolean }[] }>(
    "/api/recurring-bills",
  );
  expect(schedules.schedules.some((s) => s.active === false)).toBe(true);
});

test("a schedule ending on the 15th still raises the bill due on the 15th", async () => {
  /*
   * `endsOn` names a day and the schedule has all of it.
   *
   * It was compared with the clock — `endsOn < now`, true one second past the
   * midnight the date is stored at — so a schedule ending on the 15th was
   * switched off on the morning of the 15th and the bill it should have raised
   * that day never existed. Recurring invoices have had the right rule and a
   * comment explaining it since they were written; this module disagreed with
   * its own twin.
   *
   * The assertion is the copy, not the flag: a schedule that ends and leaves
   * its last bill behind is the failure, and "active === false" is true either
   * way.
   */
  const created = await post("/api/bills", {
    number: "LASTDAY",
    lines: [{ description: "Final month", unitPriceCents: 2_500 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-01-15",
    endsOn: "2026-01-15",
  });

  await runRecurringBills(new Date("2026-01-15T14:00:00Z"));

  const bills = await get<{ bills: { number: string }[] }>("/api/bills");
  expect(bills.bills.filter((b) => b.number.includes("LASTDAY")).length).toBe(
    2,
  );
});

/**
 * A rent bill tagged to a branch produces copies tagged to that branch.
 *
 * The copy carried the description, the quantity, the price and the tax and
 * dropped the class and the location — so a business that tags its recurring
 * costs to a job or a branch had every one of those costs land untagged, for
 * ever, with the dimension reports showing nothing against them and the
 * template on screen saying otherwise. A silent drop of exactly the field the
 * business added the dimension to see. The custom fields went the same way.
 */
test("a copied bill keeps what the template said the spending was for", async () => {
  const made = await post("/api/dimensions", {
    kind: "location",
    name: `Branch ${suffix}`,
  });
  const { dimension } = (await made.json()) as { dimension: { id: string } };

  const draft = await post("/api/bills", {
    number: "RENT-TAGGED",
    lines: [
      {
        description: "Branch rent",
        unitPriceCents: 120_000,
        locationId: dimension.id,
      },
    ],
  });
  const { bill } = (await draft.json()) as { bill: { id: string } };

  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: new Date(Date.now() - 1000).toISOString(),
  });
  expect(scheduled.status).toBe(201);

  // Other schedules in this suite may be due too; this one produced one.
  expect(await runRecurringBills()).toBeGreaterThanOrEqual(1);

  const copies = await db
    .select()
    .from(schema.bills)
    .where(eq(schema.bills.organizationId, orgId));
  const copy = copies.find(
    (row) => row.id !== bill.id && row.number === "RENT-TAGGED",
  );
  if (!copy) throw new Error("the schedule produced no copy");

  const [line] = await db
    .select()
    .from(schema.billLines)
    .where(eq(schema.billLines.billId, copy.id));
  expect(line?.locationId).toBe(dimension.id);
});

/**
 * Every field a copy is supposed to carry, asserted one at a time — and every
 * field it is supposed to leave behind, asserted absent.
 *
 * A ratchet rather than a spot check. Three fields had already been dropped by
 * accident, one at a time, each found only because somebody noticed a report
 * showing nothing against costs the template plainly tagged. A test that names
 * each field fails on the day a fourth is forgotten, and fails just as loudly
 * if one of the deliberate omissions is quietly carried instead.
 */
test("a copied bill carries every field it should and none it should not", async () => {
  const [vendor] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Supplier ${suffix}` })
    .returning();
  const [account] = await db
    .insert(schema.accounts)
    .values({
      organizationId: orgId,
      code: "6400",
      name: "Rent",
      type: "expense",
    })
    .returning();
  const [branch] = await db
    .insert(schema.dimensions)
    .values({
      organizationId: orgId,
      kind: "location",
      name: `North ${suffix}`,
    })
    .returning();
  const [job] = await db
    .insert(schema.dimensions)
    .values({ organizationId: orgId, kind: "class", name: `Fit-out ${suffix}` })
    .returning();
  if (!vendor || !account || !branch || !job) throw new Error("no fixtures");

  const billDate = new Date("2026-01-10T00:00:00Z");
  const [template] = await db
    .insert(schema.bills)
    .values({
      organizationId: orgId,
      vendorId: vendor.id,
      number: `SUP-${suffix}`,
      status: "open",
      currency: "EUR",
      // Stamped when the original was approved. A copy is not approved, so it
      // must not inherit the day the original's liability was valued on.
      rateMicro: 1_100_000,
      billDate,
      dueDate: new Date("2026-01-24T00:00:00Z"),
      subtotalCents: 120_000,
      taxCents: 24_000,
      totalCents: 144_000,
      notes: "Quarterly rent",
      customValues: { po: "PO-8841" },
      receiptFileKey: "receipts/original.pdf",
    })
    .returning();
  if (!template) throw new Error("no template bill");

  await db.insert(schema.billLines).values({
    billId: template.id,
    description: "Unit 4",
    quantityMilli: 2_500,
    unitPriceCents: 48_000,
    accountId: account.id,
    taxRateBp: 2_000,
    taxRatePpm: 200_000,
    classId: job.id,
    locationId: branch.id,
    sortOrder: 3,
  });

  const copiedOn = new Date("2026-04-10T00:00:00Z");
  const copyId = await copyBill(orgId, template.id, copiedOn);
  const [copy] = await db
    .select()
    .from(schema.bills)
    .where(eq(schema.bills.id, copyId));
  const [line] = await db
    .select()
    .from(schema.billLines)
    .where(eq(schema.billLines.billId, copyId));
  if (!copy || !line) throw new Error("the copy was not made");

  // Carried.
  expect(copy.vendorId).toBe(vendor.id);
  expect(copy.number).toBe(`SUP-${suffix}`);
  expect(copy.currency).toBe("EUR");
  expect(copy.notes).toBe("Quarterly rent");
  expect(copy.customValues).toEqual({ po: "PO-8841" });
  expect(copy.subtotalCents).toBe(120_000);
  expect(copy.taxCents).toBe(24_000);
  expect(copy.totalCents).toBe(144_000);
  expect(line.description).toBe("Unit 4");
  expect(line.quantityMilli).toBe(2_500);
  expect(line.unitPriceCents).toBe(48_000);
  expect(line.accountId).toBe(account.id);
  expect(line.taxRateBp).toBe(2_000);
  expect(line.taxRatePpm).toBe(200_000);
  expect(line.classId).toBe(job.id);
  expect(line.locationId).toBe(branch.id);
  expect(line.sortOrder).toBe(3);

  // Re-derived: the bill date is the copy's own, and the fortnight it allows
  // is measured from that rather than inherited whole.
  expect(copy.billDate.toISOString()).toBe(copiedOn.toISOString());
  expect(copy.dueDate?.toISOString()).toBe("2026-04-24T00:00:00.000Z");

  // Deliberately not carried.
  expect(copy.status).toBe("draft");
  // The rate belongs to the day this copy is approved, and approval refuses a
  // currency with no rate rather than using the column default.
  expect(copy.rateMicro).toBe(1_000_000);
  expect(copy.receiptFileKey).toBeNull();
  expect(copy.deletedAt).toBeNull();
  expect(copy.id).not.toBe(template.id);
});

/**
 * Ten runs at once raise one bill for the period.
 *
 * A slow nightly run and the next one, or two workers, both found the
 * schedule due; the copy and the move-on were separate commits, so both
 * copied.
 */
test("ten runs at once copy the template once", async () => {
  const created = await post("/api/bills", {
    number: "TEN-RUNS",
    billDate: "2026-04-01",
    lines: [{ description: "Raced rent", unitPriceCents: 31_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-05-01",
  });
  expect(scheduled.status).toBe(201);

  await Promise.all(
    Array.from({ length: 10 }, () => runRecurringBills(new Date("2026-05-02"))),
  );

  const copies = await db
    .select({ id: schema.bills.id })
    .from(schema.bills)
    .where(
      and(
        eq(schema.bills.organizationId, orgId),
        eq(schema.bills.number, "TEN-RUNS"),
      ),
    );
  // The template and one copy.
  expect(copies).toHaveLength(2);
}, 30_000);

/**
 * Started again, a stopped schedule raises from today on.
 *
 * Stopping left the next run where it was, so rent stopped for five months
 * and started again still said five months ago, and each night's run raised
 * another of the months it had been stopped for.
 */
test("a schedule started again picks up from today", async () => {
  const created = await post("/api/bills", {
    number: "LEASE-TEMPLATE",
    billDate: "2026-01-01",
    lines: [{ description: "Van lease", unitPriceCents: 41_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  const now = new Date();
  const fiveMonthsAgo = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1),
  );
  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: fiveMonthsAgo.toISOString().slice(0, 10),
    name: "Lease",
  });
  const { schedule } = (await scheduled.json()) as {
    schedule: { id: string };
  };
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/recurring-bills/${schedule.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  expect((await patch({ active: false })).status).toBe(200);
  const resumed = await patch({ active: true });
  const { schedule: after } = (await resumed.json()) as {
    schedule: { nextRunAt: string };
  };
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  expect(new Date(after.nextRunAt).getTime()).toBeGreaterThanOrEqual(
    today - 86_400_000,
  );
});

/**
 * A template whose account was archived since is held, not copied.
 *
 * The copy would be a draft that approval then refuses, every period, with
 * nothing to say why until somebody pressed Approve. The run is held instead,
 * the schedule stays on the same day, and the list says which account by
 * name — so restoring it lets the next run raise the bill it missed.
 */
test("a schedule whose template's account was archived since is held, by name", async () => {
  const storage = await ensureAccount(orgId, {
    code: "6974",
    name: "Archive boxes",
    type: "expense",
  });
  const created = await post("/api/bills", {
    number: "BOXES",
    billDate: "2026-03-01",
    lines: [
      { description: "Boxes", unitPriceCents: 4_400, accountId: storage },
    ],
  });
  expect(created.status).toBe(201);
  const { bill } = (await created.json()) as { bill: { id: string } };
  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-04-01",
    name: "Boxes",
  });
  const { schedule } = (await scheduled.json()) as {
    schedule: { id: string };
  };
  await db
    .update(schema.accounts)
    .set({ archivedAt: new Date() })
    .where(eq(schema.accounts.id, storage));

  const before = (await get<{ bills: { id: string }[] }>("/api/bills")).bills
    .length;
  const held: { scheduleId: string; reason: string }[] = [];
  await runRecurringBills(new Date("2026-04-02"), held);
  expect(held.find((h) => h.scheduleId === schedule.id)?.reason).toContain(
    "Archive boxes",
  );
  expect(
    (await get<{ bills: { id: string }[] }>("/api/bills")).bills,
  ).toHaveLength(before);

  const listed = await get<{
    schedules: {
      id: string;
      nextRunAt: string;
      generatedCount: number;
      held: string | null;
    }[];
  }>("/api/recurring-bills");
  const boxes = listed.schedules.find((s) => s.id === schedule.id);
  expect(boxes?.generatedCount).toBe(0);
  expect(boxes?.nextRunAt.slice(0, 10)).toBe("2026-04-01");
  expect(boxes?.held).toContain("Archive boxes");

  // Out of the way of every other suite's run in this process.
  await db
    .update(schema.recurringBills)
    .set({ active: false })
    .where(eq(schema.recurringBills.id, schedule.id));
});

/**
 * The 31st stays the 31st.
 *
 * A schedule keeps the day it was set for, because February clamps its next
 * run to the 28th and a run stepped from there stayed on the 28th for good.
 */
test("a schedule on the 31st runs 31 Jan, 28 Feb, 31 Mar", async () => {
  const created = await post("/api/bills", {
    number: `END-${suffix}`,
    billDate: "2026-01-01",
    dueDate: "2026-01-15",
    lines: [{ description: "Storage unit", unitPriceCents: 12_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };

  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-01-31",
    name: "Storage",
  });
  expect(scheduled.status).toBe(201);
  const { schedule } = (await scheduled.json()) as {
    schedule: { id: string; anchorDay: number | null };
  };
  expect(schedule.anchorDay).toBe(31);

  const nextRun = async () => {
    const [row] = await db
      .select({ at: schema.recurringBills.nextRunAt })
      .from(schema.recurringBills)
      .where(eq(schema.recurringBills.id, schedule.id));
    return row?.at.toISOString().slice(0, 10);
  };
  await runRecurringBills(new Date("2026-01-31T12:00:00Z"));
  expect(await nextRun()).toBe("2026-02-28");
  await runRecurringBills(new Date("2026-02-28T12:00:00Z"));
  expect(await nextRun()).toBe("2026-03-31");

  // A date picked by hand moves the day with it.
  const moved = await app.request(
    `http://localhost/api/recurring-bills/${schedule.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ nextRunAt: "2026-05-15" }),
    },
  );
  expect(
    ((await moved.json()) as { schedule: { anchorDay: number } }).schedule
      .anchorDay,
  ).toBe(15);
  // Stopped, so the runs in the tests after this one leave it alone.
  await app.request(`http://localhost/api/recurring-bills/${schedule.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ active: false }),
  });
});

/**
 * How often and until when, changed after the schedule is made.
 *
 * Only creation read the rhythm and the end, so a rent bill that went
 * quarterly answered 200 and went on drafting every month. What the run and
 * the template decide is refused by name, and an empty edit is a 400 rather
 * than the driver's 500.
 */
test("a bill schedule's rhythm and end can be changed, and the run's fields cannot", async () => {
  const created = await post("/api/bills", {
    number: `RENT-${suffix}`,
    billDate: "2026-01-01",
    lines: [{ description: "Rent", unitPriceCents: 90_000 }],
  });
  const { bill } = (await created.json()) as { bill: { id: string } };
  const scheduled = await post("/api/recurring-bills", {
    templateBillId: bill.id,
    interval: "monthly",
    nextRunAt: "2026-11-01",
  });
  expect(scheduled.status).toBe(201);
  const { schedule } = (await scheduled.json()) as {
    schedule: { id: string };
  };
  const patch = (body: unknown) =>
    app.request(`http://localhost/api/recurring-bills/${schedule.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  const changed = await patch({
    interval: "quarterly",
    intervalCount: 2,
    endsOn: "2027-12-31",
  });
  expect(changed.status).toBe(200);
  const { schedule: after } = (await changed.json()) as {
    schedule: { interval: string; intervalCount: number; endsOn: string };
  };
  expect([after.interval, after.intervalCount]).toEqual(["quarterly", 2]);
  expect(after.endsOn.slice(0, 10)).toBe("2027-12-31");

  const cleared = await patch({ endsOn: null });
  const { schedule: open } = (await cleared.json()) as {
    schedule: { endsOn: string | null };
  };
  expect(open.endsOn).toBeNull();

  for (const body of [
    { interval: "fortnightly" },
    { intervalCount: 0 },
    { endsOn: "the spring" },
    { templateBillId: crypto.randomUUID() },
    { vendorId: crypto.randomUUID() },
    { generatedCount: 9 },
    {},
  ]) {
    const res = await patch(body);
    expect([body, res.status]).toEqual([body, 400]);
  }
  expect(
    ((await (await patch({ generatedCount: 9 })).json()) as { error: string })
      .error,
  ).toContain("generatedCount");
});
