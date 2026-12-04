import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, like, schema } from "@sentrello/db";
import { postJournalEntry } from "@sentrello/db/ledger";
import type { SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp, registerForTest } from "@sentrello/module-sdk";
import { depreciationSchedule, monthOf } from "./fixed-assets";
import proAccounting from "./index";

/**
 * A van does not cost thirty thousand pounds this year.
 *
 * It costs a slice of thirty thousand pounds every month for six years, and
 * the whole of this feature is the arithmetic of that slice: it has to add up
 * to exactly what was spent less what the thing will be worth at the end, in
 * whole cents, however many months it is divided into. A schedule that is a
 * penny out leaves a balance sheet that never quite clears, and nobody finds
 * out until the asset is sold years later.
 */
const suffix = crypto.randomUUID().slice(0, 8);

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
let van = "";
let expense = "";
let accumulated = "";
let cash = "";
let gains = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

async function account(code: string, name: string, type: string) {
  const res = await post("/api/accounts", { code, name, type });
  const { account: made } = (await res.json()) as { account: { id: string } };
  return made.id;
}

async function asset(body: Record<string, unknown> = {}) {
  const res = await post("/api/fixed-assets", {
    name: "Van",
    costCents: 3_000_000,
    salvageCents: 0,
    acquiredOn: "2026-01-10T00:00:00Z",
    lifeMonths: 60,
    assetAccountId: van,
    expenseAccountId: expense,
    accumulatedAccountId: accumulated,
    ...body,
  });
  return res;
}

/**
 * Everything one test made, taken back out.
 *
 * The assets and the entries together: leaving the entries behind makes the
 * next test's account balances the sum of every test before it, and the
 * arithmetic that is the whole point of this file stops meaning anything.
 */
async function clear() {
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
    .delete(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  await db
    .delete(schema.fixedAssets)
    .where(eq(schema.fixedAssets.organizationId, orgId));
}

/** Every line posted against one account, net. */
async function balanceOf(accountId: string) {
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.organizationId, orgId));
  return lines
    .filter((row) => row.journal_lines.accountId === accountId)
    .reduce(
      (sum, row) =>
        sum + row.journal_lines.debitCents - row.journal_lines.creditCents,
      0,
    );
}

beforeAll(async () => {
  registerForTest(proAccounting, app);
  const core = join(import.meta.dir, "../../../..");
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  registerForTest(money, app);

  const signUp = await signUpAsOwner({
    email: `assets-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Assets ${suffix}`, slug: `assets-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  van = await account("1500", "Vehicles", "asset");
  accumulated = await account("1590", "Accumulated depreciation", "asset");
  expense = await account("6500", "Depreciation", "expense");
  cash = await account("1000", "Cash", "asset");
  gains = await account("4900", "Gain on disposal", "income");
});

afterAll(async () => {
  const entries = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  for (const entry of entries) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  for (const t of [
    schema.fixedAssets,
    schema.journalEntries,
    schema.accounts,
    schema.securityEvents,
    schema.ledgerSettings,
  ]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

test("none of assets and periods exists without entitlement", async () => {
  // The loader never registers a Pro bundle on a Free instance, so these
  // paths do not exist there at all. This pins the second layer: a licence
  // that lapses while the process runs takes the routes with it — the same
  // thing banking.test.ts pins for banking, missing here since fixed assets,
  // budgets and year-end moved.
  const lapsed = registerForTest(proAccounting, createModuleApp(), () => false);
  for (const path of ["/api/fixed-assets", "/api/budgets", "/api/year-end"]) {
    const res = await lapsed.request(`http://localhost${path}`, { headers });
    expect(res.status).toBe(404);
  }
});

/**
 * The property everything else rests on.
 *
 * Swept across awkward numbers rather than checked on one: the cases that go
 * wrong are the ones that do not divide, and a single example is exactly the
 * one somebody chose because it worked.
 */
test("a schedule always adds up to the cost less the salvage", () => {
  const costs = [3_000_000, 100_001, 999, 7, 123_457];
  const lives = [1, 2, 3, 7, 12, 60, 37];
  const salvages = [0, 1, 500];

  for (const costCents of costs) {
    for (const lifeMonths of lives) {
      for (const salvageCents of salvages) {
        if (salvageCents >= costCents) continue;
        for (const method of ["straight-line", "reducing-balance"]) {
          const slices = depreciationSchedule({
            costCents,
            salvageCents,
            acquiredOn: new Date("2026-01-10T00:00:00Z"),
            method,
            lifeMonths,
            rateBp: 2_500,
          });
          const total = slices.reduce((sum, s) => sum + s.amountCents, 0);
          expect(total).toBe(costCents - salvageCents);
          // Whole cents, and never a negative slice — a month that gives
          // money back is depreciation running past the end of the life.
          for (const slice of slices) {
            expect(Number.isInteger(slice.amountCents)).toBe(true);
            expect(slice.amountCents).toBeGreaterThan(0);
          }
        }
      }
    }
  }
});

test("straight line divides evenly and the last month carries the remainder", () => {
  const slices = depreciationSchedule({
    costCents: 1_000,
    salvageCents: 0,
    acquiredOn: new Date("2026-01-10T00:00:00Z"),
    method: "straight-line",
    lifeMonths: 3,
    rateBp: null,
  });
  expect(slices.map((s) => s.amountCents)).toEqual([333, 333, 334]);
  // The first slice belongs to the month it was bought in, not to today.
  expect(slices[0]?.month.toISOString().slice(0, 7)).toBe("2026-01");
});

test("reducing balance takes less every month and still lands exactly", () => {
  const slices = depreciationSchedule({
    costCents: 1_000_000,
    salvageCents: 100_000,
    acquiredOn: new Date("2026-01-10T00:00:00Z"),
    method: "reducing-balance",
    lifeMonths: 24,
    rateBp: 2_500,
  });
  const first = slices[0]?.amountCents ?? 0;
  const second = slices[1]?.amountCents ?? 0;
  expect(second).toBeLessThan(first);
  expect(slices.reduce((sum, s) => sum + s.amountCents, 0)).toBe(900_000);
});

/**
 * A month is posted once, whatever happens.
 *
 * The job runs monthly, somebody can press the button, and a server can
 * restart between the posting and anything that records it. Posting a month
 * twice doubles the expense and understates the asset, and the books still
 * balance while it does.
 */
test("catching up posts every month due, and never a month twice", async () => {
  const made = await asset({ costCents: 1_200, lifeMonths: 12 });
  expect(made.status).toBe(201);

  const first = await post("/api/fixed-assets/depreciate", {});
  const run = (await first.json()) as { posted: number };
  // Bought in January; every month from then to now is owed.
  expect(run.posted).toBeGreaterThan(1);

  const again = await post("/api/fixed-assets/depreciate", {});
  expect(((await again.json()) as { posted: number }).posted).toBe(0);

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        like(schema.journalEntries.source, "depreciation:%"),
      ),
    );
  expect(new Set(entries.map((e) => e.source)).size).toBe(entries.length);
  // And the expense equals what the contra-asset has accumulated.
  expect(await balanceOf(expense)).toBe(-(await balanceOf(accumulated)));

  await clear();
});

/**
 * A slice belongs to its own month, not to the day the job ran.
 *
 * A business that catches up in September would otherwise have eight months of
 * depreciation land in September: a profit and loss that is wrong in nine
 * periods at once, and a year-to-date figure that is right by accident.
 */
test("each slice is dated in the month it belongs to", async () => {
  await asset({ costCents: 1_200, lifeMonths: 12 });
  await post("/api/fixed-assets/depreciate", {});

  const entries = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        like(schema.journalEntries.source, "depreciation:%"),
      ),
    );
  for (const entry of entries) {
    const month = (entry.source ?? "").split(":")[2];
    expect(entry.postedAt.toISOString().slice(0, 7)).toBe(month ?? "");
  }

  await clear();
});

/**
 * Three different accounts, or the entry says nothing at all.
 *
 * The expense and the accumulated account being the same posts a debit and a
 * credit to one account: perfectly balanced, no effect, and no depreciation
 * ever appears anywhere. Nothing downstream can catch it, because the books
 * add up.
 */
test("the three accounts have to be different", async () => {
  const res = await asset({ accumulatedAccountId: expense });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "different",
  );
});

test("an asset worth more at the end than it cost is refused", async () => {
  const res = await asset({ costCents: 1_000, salvageCents: 1_000 });
  // A schedule of nothing, which reads as a broken product rather than a
  // refusal.
  expect(res.status).toBe(400);
});

test("a reducing balance rate of 100% a year or more is refused", async () => {
  const res = await asset({ method: "reducing-balance", rateBp: 10_000 });
  expect(res.status).toBe(400);
});

test("the purchase is only posted when the business says it was not", async () => {
  const quiet = await asset({ name: "Already on a bill" });
  expect(quiet.status).toBe(201);
  expect(await balanceOf(van)).toBe(0);

  const bought = await asset({
    name: "Bought here",
    costCents: 500_000,
    paidFromAccountId: cash,
  });
  expect(bought.status).toBe(201);
  // The van on the balance sheet, the cash gone from the bank.
  expect(await balanceOf(van)).toBe(500_000);
  expect(await balanceOf(cash)).toBe(-500_000);

  await clear();
});

/**
 * Selling it has to do three things at once.
 *
 * The cost comes off, everything taken so far comes off with it, and the
 * difference between what is left and what was received is this year's gain or
 * loss. Half of it leaves an asset the business no longer owns on its balance
 * sheet forever, which is the commonest thing wrong with a small business's
 * books.
 */
test("disposal clears the asset, its depreciation, and books the difference", async () => {
  const made = await asset({
    name: "Sold van",
    costCents: 1_200,
    lifeMonths: 12,
    paidFromAccountId: cash,
  });
  const { asset: row } = (await made.json()) as { asset: { id: string } };
  await post("/api/fixed-assets/depreciate", {});

  const takenBefore = -(await balanceOf(accumulated));
  const bookValue = 1_200 - takenBefore;
  expect(takenBefore).toBeGreaterThan(0);

  const sold = await post(`/api/fixed-assets/${row.id}/dispose`, {
    proceedsCents: bookValue + 500,
    receivedIntoAccountId: cash,
    gainLossAccountId: gains,
  });
  expect(sold.status).toBe(200);
  const outcome = (await sold.json()) as {
    gainCents: number;
    lossCents: number;
    bookValueCents: number;
  };
  expect(outcome.bookValueCents).toBe(bookValue);
  expect(outcome.gainCents).toBe(500);
  expect(outcome.lossCents).toBe(0);

  // Nothing of it is left anywhere on the balance sheet.
  expect(await balanceOf(van)).toBe(0);
  expect(await balanceOf(accumulated)).toBe(0);
  // And the gain is income, not a smaller expense.
  expect(await balanceOf(gains)).toBe(-500);

  /*
   * And the register says what it fetched, and how far it was depreciated.
   *
   * `disposalProceedsCents` was collected on the disposal form, posted into the
   * books and shown nowhere, so the register could not tell a van sold for four
   * thousand from one taken to the tip. `depreciatedThrough` was written after
   * every slice and read by nothing — and read from the books here rather than
   * from that column, because a run that dies between the posting and the
   * update leaves it behind for ever.
   */
  const register = (await (await req("/api/fixed-assets")).json()) as {
    assets: {
      id: string;
      disposalProceedsCents: number | null;
      depreciatedThroughMonth: string | null;
    }[];
  };
  const listed = register.assets.find((a) => a.id === row.id);
  expect(listed?.disposalProceedsCents).toBe(bookValue + 500);
  expect(listed?.depreciatedThroughMonth).toMatch(/^\d{4}-\d{2}$/);
});

test("an asset that has gone is not depreciated again, and not sold twice", async () => {
  const [sold] = await db
    .select()
    .from(schema.fixedAssets)
    .where(eq(schema.fixedAssets.organizationId, orgId))
    .limit(1);
  if (!sold?.disposedOn) throw new Error("expected a disposed asset");

  const again = await post(`/api/fixed-assets/${sold.id}/dispose`, {
    proceedsCents: 0,
    gainLossAccountId: gains,
  });
  expect(again.status).toBe(409);

  const before = await balanceOf(expense);
  await post("/api/fixed-assets/depreciate", {});
  expect(await balanceOf(expense)).toBe(before);
});

/**
 * Sold before anybody caught up on it.
 *
 * The disposal takes everything left on the asset in one entry, so a month
 * posted afterwards is depreciation on something the business does not own —
 * and it lands on the balance sheet as a negative asset nobody can explain.
 *
 * The earlier test could not see this: by the time it disposed of its asset
 * every month owed had already been posted, so excluding disposed assets or
 * not made no difference to what happened next.
 */
test("an asset sold before it was caught up on is not depreciated afterwards", async () => {
  await clear();
  const made = await asset({
    name: "Sold early",
    costCents: 1_200,
    lifeMonths: 12,
    acquiredOn: "2026-01-10T00:00:00Z",
  });
  const { asset: row } = (await made.json()) as { asset: { id: string } };

  // Straight from bought to gone, with eight or nine months owed on it.
  const sold = await post(`/api/fixed-assets/${row.id}/dispose`, {
    proceedsCents: 0,
    gainLossAccountId: gains,
  });
  expect(sold.status).toBe(200);

  const run = await post("/api/fixed-assets/depreciate", {});
  expect(((await run.json()) as { posted: number }).posted).toBe(0);
  expect(await balanceOf(expense)).toBe(0);

  await clear();
});

test("ten disposals of one asset at once post one disposal", async () => {
  await clear();
  const made = await asset({ name: "Raced van", costCents: 1_200 });
  const { asset: row } = (await made.json()) as { asset: { id: string } };
  const answers = await Promise.all(
    Array.from({ length: 10 }, () =>
      post(`/api/fixed-assets/${row.id}/dispose`, {
        proceedsCents: 0,
        gainLossAccountId: gains,
      }),
    ),
  );
  expect(answers.map((r) => r.status).sort()).toEqual([
    200,
    ...Array(9).fill(409),
  ]);
  const posted = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, `asset-disposal:${row.id}`),
      ),
    );
  expect(posted).toHaveLength(1);
  await clear();
}, 30_000);

/**
 * A disposal and a depreciation run at once leave nothing on the contra-asset.
 *
 * The disposal read what had been taken before it claimed the asset, and the
 * run read its list of assets before its lock, so a month posted in between
 * stayed on accumulated depreciation after the asset had gone. Whichever
 * goes first now, the other sees it: the run skips a disposed asset, and the
 * disposal takes off every month the run posted.
 */
test("a disposal racing a depreciation run leaves nothing behind", async () => {
  for (let round = 0; round < 5; round += 1) {
    await clear();
    const made = await asset({
      name: `Raced ${round}`,
      costCents: 1_200,
      lifeMonths: 12,
    });
    const { asset: row } = (await made.json()) as { asset: { id: string } };
    await Promise.all([
      post(`/api/fixed-assets/${row.id}/dispose`, {
        proceedsCents: 0,
        gainLossAccountId: gains,
      }),
      post("/api/fixed-assets/depreciate", {}),
    ]);
    expect(await balanceOf(accumulated)).toBe(0);
  }
  await clear();
}, 30_000);

test("another business's asset cannot be disposed of", async () => {
  const res = await post(`/api/fixed-assets/${crypto.randomUUID()}/dispose`, {
    proceedsCents: 0,
    gainLossAccountId: gains,
  });
  expect(res.status).toBe(404);
});

test("a month is the month the date falls in, wherever the clock is", () => {
  // Ten to midnight on the last day of a month, in a place that is already
  // into the next one. The slice belongs to the month the ledger is keeping.
  expect(monthOf(new Date("2026-01-31T23:50:00Z")).toISOString()).toBe(
    "2026-01-01T00:00:00.000Z",
  );
});

/**
 * "Depreciated to" is the month of the entry's day where the business is.
 *
 * It read the UTC month of `posted_at`, so an adjustment an accountant in New
 * York posted at half past eleven on 31 October, already November in UTC,
 * said the asset had been depreciated a month further than it had.
 */
test("New York: the register's month is the business's month", async () => {
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));
  try {
    const made = await asset({ name: "New York van" });
    const { asset: row } = (await made.json()) as { asset: { id: string } };
    const through = async () =>
      (
        (await (await req("/api/fixed-assets")).json()) as {
          assets: { id: string; depreciatedThroughMonth: string | null }[];
        }
      ).assets.find((a) => a.id === row.id)?.depreciatedThroughMonth;
    const adjust = (at: Date, day: boolean) =>
      postJournalEntry(
        orgId,
        "Adjustment",
        `adjust:${crypto.randomUUID()}`,
        [
          { accountId: expense, debitCents: 100 },
          { accountId: accumulated, creditCents: 100 },
        ],
        at,
        { day },
      );

    // EDT is UTC-4: 23:30 on 31 October 2026.
    await adjust(new Date("2026-11-01T03:30:00.000Z"), false);
    expect(await through()).toBe("2026-10");
    // Dated the 1st of December, a day: December, wherever the clock is.
    await adjust(new Date("2026-12-01T00:00:00.000Z"), true);
    expect(await through()).toBe("2026-12");
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
    await clear();
  }
});

/**
 * A month that has not finished has no slice yet.
 *
 * The job runs on the first of the month, and its own comment says why:
 * "the month that just ended is complete before anything is posted for it."
 * The ceiling was the month the run falls in, so on the first of February it
 * posted February's slice, dated the 28th — a month of depreciation in the
 * books before a day of it had been incurred, and a future-dated entry that
 * every report run without an end date picks up. A balance sheet asked for
 * today showed an asset already a month older than it was.
 */
test("the month the run falls in is not depreciated yet", async () => {
  const thisMonth = new Date();
  thisMonth.setUTCDate(1);
  const lastMonth = new Date(thisMonth);
  lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1);

  // Bought this month: nothing has been incurred yet.
  await asset({
    name: "Bought this month",
    costCents: 1_200,
    salvageCents: 0,
    lifeMonths: 12,
    acquiredOn: thisMonth.toISOString(),
  });
  const now = await post("/api/fixed-assets/depreciate", {});
  expect(((await now.json()) as { posted: number }).posted).toBe(0);
  await clear();

  // Bought last month: exactly one slice, and it is last month's.
  await asset({
    name: "Bought last month",
    costCents: 1_200,
    salvageCents: 0,
    lifeMonths: 12,
    acquiredOn: lastMonth.toISOString(),
  });
  const caught = await post("/api/fixed-assets/depreciate", {});
  expect(((await caught.json()) as { posted: number }).posted).toBe(1);

  const [entry] = await db
    .select()
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        like(schema.journalEntries.source, "depreciation:%"),
      ),
    );
  expect(entry?.postedAt.toISOString().slice(0, 7)).toBe(
    lastMonth.toISOString().slice(0, 7),
  );

  await clear();
});

/**
 * The gain the books took is the one the screen says was taken.
 *
 * The disposal panel works out a gain from the book value it was handed when
 * the page loaded, and shows it under the form — which is right, because the
 * decision happens before the posting. The posting then works the figure out
 * again from the ledger, and returns it. Nothing read that answer: the panel
 * closed, and whatever was actually booked was never said out loud.
 *
 * Mostly the two agree. "Mostly" is not a word to use about a disposal, and
 * the case where they part is the ordinary one — a depreciation run posts
 * while the panel is open, and every figure it was holding is a month stale.
 */
test("the assets screen reports the figure the disposal posted", async () => {
  const screen = await Bun.file(
    join(import.meta.dir, "../ui/src/accounting.tsx"),
  ).text();

  const disposal = screen.slice(screen.indexOf("function DisposeAsset"));
  // The answer is passed out of the panel…
  expect(disposal).toContain("onSuccess: (posted) => onDone(posted)");

  // …and printed by the screen that outlives it.
  const list = screen.slice(screen.indexOf("export function Assets"));
  expect(list).toContain("posted.gainCents");
  expect(list).toContain("posted.lossCents");
});

/**
 * Ten runs at once post each month once.
 *
 * The button pressed while the monthly job runs, or pressed twice: both read
 * the months already posted before either wrote one.
 */
describe("depreciation raced", () => {
  afterEach(clear);

  test("ten runs at once post each month once", async () => {
    expect((await asset({ costCents: 1_200, lifeMonths: 12 })).status).toBe(
      201,
    );
    await Promise.all(
      Array.from({ length: 10 }, () =>
        post("/api/fixed-assets/depreciate", {}),
      ),
    );
    const entries = await db
      .select({ source: schema.journalEntries.source })
      .from(schema.journalEntries)
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          like(schema.journalEntries.source, "depreciation:%"),
        ),
      );
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map((e) => e.source)).size).toBe(entries.length);
  }, 30_000);
});

/**
 * Two assets on one accumulated depreciation account.
 *
 * The usual chart has one such account for every vehicle, or every piece of
 * equipment. Disposing of the first read the whole account's balance as its
 * depreciation, cleared the second's along with it, and booked a gain the
 * business never made.
 */
describe("a shared accumulated account", () => {
  afterEach(clear);

  /** What one asset's own monthly slices have put on the account. */
  async function ownSlices(assetId: string) {
    const rows = await db
      .select({ credit: schema.journalLines.creditCents })
      .from(schema.journalLines)
      .innerJoin(
        schema.journalEntries,
        eq(schema.journalEntries.id, schema.journalLines.entryId),
      )
      .where(
        and(
          eq(schema.journalEntries.organizationId, orgId),
          eq(schema.journalLines.accountId, accumulated),
          like(schema.journalEntries.source, `depreciation:${assetId}:%`),
        ),
      );
    return rows.reduce((sum, row) => sum + row.credit, 0);
  }

  test("disposing of one leaves the other's depreciation alone", async () => {
    const first = (await (
      await asset({ name: "First van", costCents: 1_200, lifeMonths: 12 })
    ).json()) as { asset: { id: string } };
    const second = (await (
      await asset({ name: "Second van", costCents: 2_400, lifeMonths: 12 })
    ).json()) as { asset: { id: string } };
    await post("/api/fixed-assets/depreciate", {});

    const firstTaken = await ownSlices(first.asset.id);
    const secondTaken = await ownSlices(second.asset.id);
    expect(firstTaken).toBeGreaterThan(0);
    expect(secondTaken).toBeGreaterThan(firstTaken);

    const sold = await post(`/api/fixed-assets/${first.asset.id}/dispose`, {
      proceedsCents: 1_200 - firstTaken + 100,
      receivedIntoAccountId: cash,
      gainLossAccountId: gains,
    });
    expect(sold.status).toBe(200);
    const outcome = (await sold.json()) as {
      gainCents: number;
      bookValueCents: number;
    };
    expect(outcome.bookValueCents).toBe(1_200 - firstTaken);
    expect(outcome.gainCents).toBe(100);

    // The second van's depreciation is still on the account, and all of it.
    expect(-(await balanceOf(accumulated))).toBe(secondTaken);

    const register = (await (await req("/api/fixed-assets")).json()) as {
      assets: { id: string; takenCents: number; bookValueCents: number }[];
    };
    const kept = register.assets.find((a) => a.id === second.asset.id);
    expect(kept?.takenCents).toBe(secondTaken);
    expect(kept?.bookValueCents).toBe(2_400 - secondTaken);
    const gone = register.assets.find((a) => a.id === first.asset.id);
    expect(gone?.takenCents).toBe(0);
  });
});
