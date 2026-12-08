import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/pro-accounting/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Bookkeeping's own screens: bills, the bank, budgets, fixed assets, the
 * reports and the tax and currency settings, and invoices that repeat.
 *
 * Read back as the person keeping the books reads them — what is owed and to
 * whom, which bank line is still unmatched, whether the trial balance
 * balances — and what each button sends, because the module's own tests
 * reach only its routes.
 */
let server = serve({});
afterEach(() => server.restore());

const accounts = [
  { id: "a-bank", code: "1000", name: "Checking", type: "asset", isBank: true },
  { id: "a-cash", code: "1010", name: "Petty cash", type: "asset" },
  { id: "a-van", code: "1500", name: "Vehicles", type: "asset" },
  {
    id: "a-acc",
    code: "1510",
    name: "Accumulated depreciation",
    type: "asset",
  },
  { id: "a-rent", code: "6100", name: "Rent", type: "expense" },
  { id: "a-dep", code: "6200", name: "Depreciation", type: "expense" },
  { id: "a-sales", code: "4000", name: "Sales", type: "income" },
];

function bill(over: Record<string, unknown>) {
  return {
    id: "b1",
    number: "SUP-1042",
    vendorId: "v1",
    status: "open",
    currency: "USD",
    billDate: "2026-11-02T00:00:00.000Z",
    dueDate: "2026-12-02T00:00:00.000Z",
    totalCents: 48_000,
    paidCents: 0,
    balanceDue: 48_000,
    receiptFileKey: null,
    ...over,
  };
}

const purchaseTax = {
  id: "tx1",
  name: "State tax",
  ratePpm: 62_500,
  rateBp: 625,
  categoryCode: "standard",
  active: true,
  appliesTo: "both",
  compound: false,
  withholding: false,
  recoverable: true,
  regime: "us",
  jurisdiction: "US-TX",
};

function billRoutes(bills: unknown[]) {
  return {
    "/api/bills": { bills, total: bills.length },
    "/api/bills/vendors": {
      vendors: [
        { id: "v1", name: "Kestrel Supplies" },
        { id: "v2", name: "Harbour Rentals" },
      ],
    },
    "/api/accounts": { accounts },
    "/api/invoicing/taxes": { taxes: [purchaseTax] },
    "/api/dimensions": {
      dimensions: [
        {
          id: "d1",
          kind: "class",
          name: "Roofing",
          code: null,
          archivedAt: null,
        },
      ],
    },
    "/api/accounting/custom-fields": { customFields: [] },
    "/api/vendor-credits": {
      credits: [
        {
          id: "c1",
          vendorId: "v1",
          number: "CN-204",
          issuedAt: "2026-11-10T00:00:00.000Z",
          amountCents: 5_000,
          expenseAccountId: "a-rent",
          voidedAt: null,
          appliedCents: 0,
          remainingCents: 5_000,
        },
      ],
      applications: [],
    },
    "/api/recurring-bills": {
      schedules: [
        {
          id: "s1",
          name: "Workshop rent",
          interval: "monthly",
          intervalCount: 1,
          nextRunAt: "2026-12-15T00:00:00.000Z",
          generatedCount: 4,
          active: true,
          templateBillId: "b2",
          held: null,
        },
      ],
    },
    "/api/views": { views: [] },
    "/api/profile/columns": { columns: {} },
    "/api/bills/b1": {
      lines: [
        {
          id: "l1",
          description: "Timber",
          quantityMilli: 2_000,
          unitPriceCents: 24_000,
          taxRatePpm: null,
          taxRateBp: 0,
          accountId: "a-rent",
        },
      ],
      payments: [],
    },
  };
}

test("bills say who is owed what, and what each can still have done to it", async () => {
  server = serve(
    billRoutes([
      bill({}),
      bill({ id: "b2", number: null, vendorId: null, status: "draft" }),
      bill({
        id: "b3",
        number: "SUP-9",
        status: "paid",
        paidCents: 48_000,
        balanceDue: 0,
      }),
    ]),
  );
  const screen = await draw("accounting-bills");
  const text = screen.text();
  expect(text).toContain("Kestrel Supplies");
  expect(text).toContain("SUP-1042");
  expect(text).toContain("$480.00");
  // The credit note is money off a bill until it goes on one.
  expect(text).toContain("CN-204");
  expect(text).toContain("$50.00 left");
  expect(text).toContain("Bills that repeat");
  expect(text).toContain("Workshop rent");
  // A bill with no supplier is still named for a screen reader.
  expect(
    screen.node.querySelector(
      '[aria-label="Open the bill from a supplier nobody has named"]',
    ),
  ).not.toBeNull();
  expect(button("Approve", screen.node)).toBeDefined();
  expect(button("Pay in full", screen.node)).toBeDefined();

  // Opening a bill shows its lines and that nothing is paid yet.
  await act(async () =>
    screen.node
      .querySelector<HTMLButtonElement>(
        '[aria-label="Open the bill SUP-1042 from Kestrel Supplies"]',
      )
      ?.click(),
  );
  await settle();
  expect(screen.text()).toContain("Timber");
  expect(screen.text()).toContain("Nothing paid against it yet.");
  screen.stop();
});

test("a new bill sends its amount in cents with the purchase tax's rate", async () => {
  server = serve({ ...billRoutes([]), "POST /api/bills": { bill: bill({}) } });
  const screen = await draw("accounting-bills");
  expect(screen.text()).toContain("No bills yet");
  type(field("Their reference"), "SUP-77");
  type(field("Amount"), "125.50");
  choose(field<HTMLSelectElement>("Supplier"), "v2");
  choose(field<HTMLSelectElement>("Tax"), "tx1");
  choose(field<HTMLSelectElement>("Category"), "a-rent");
  await act(async () =>
    screen.node
      .querySelector<HTMLButtonElement>('[aria-label="Add the bill"]')
      ?.click(),
  );
  await settle();
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/bills",
  );
  const body = JSON.parse(sent?.body ?? "{}");
  expect(body).toMatchObject({ number: "SUP-77", vendorId: "v2" });
  expect(body.lines[0]).toMatchObject({
    unitPriceCents: 12_550,
    accountId: "a-rent",
    taxDefinitionId: "tx1",
    taxRatePpm: 62_500,
  });
  screen.stop();
});

test("paying a bill in full asks first, then records the whole balance", async () => {
  server = serve({
    ...billRoutes([bill({})]),
    "POST /api/bills/b1/payments": {},
  });
  const screen = await draw("accounting-bills");
  await press("Pay in full", screen.node);
  expect(document.body.textContent).toContain(
    "Pay $480.00 to Kestrel Supplies?",
  );
  await press("Record it as paid");
  const paid = server.calls.find((c) => c.path === "/api/bills/b1/payments");
  expect(JSON.parse(paid?.body ?? "{}")).toEqual({ amountCents: 48_000 });
  screen.stop();
});

test("a supplier's credit is recorded in cents against the expense it reverses", async () => {
  server = serve({ ...billRoutes([bill({})]), "POST /api/vendor-credits": {} });
  const screen = await draw("accounting-bills");
  await press("Record a credit", screen.node);
  const form = screen.node
    .querySelector("[placeholder='CN-204']")
    ?.closest("div");
  if (!form) throw new Error("no credit form");
  type(
    screen.node.querySelector<HTMLInputElement>(
      "[placeholder='CN-204']",
    ) as HTMLInputElement,
    "CN-300",
  );
  type(field("Amount", form), "19.99");
  choose(field<HTMLSelectElement>("Comes back off", form), "a-rent");
  await press("Record it", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/vendor-credits",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({
    number: "CN-300",
    amountCents: 1_999,
    expenseAccountId: "a-rent",
  });
  screen.stop();
});

test("a bill list the server refuses says why", async () => {
  server = serve({
    ...billRoutes([]),
    "/api/bills": new Refusal(403, "this needs bookkeeping: read"),
  });
  const screen = await draw("accounting-bills");
  expect(screen.text()).toContain("this needs bookkeeping: read");
  screen.stop();
});

const provider = {
  id: "p1",
  name: "Open Banking Link",
  countries: ["GB", "IE"],
  payments: true,
  rails: ["Faster Payments"],
  recurringPayments: true,
  onboarding: "Sign up on their site and paste the keys here.",
  hostedConnection: true,
  connected: true,
  clientId: "client-1",
  testMode: true,
  verifiedAt: "2026-11-01T00:00:00.000Z",
};

function bankRoutes(lines: unknown[]) {
  return {
    "/api/bank-feeds/providers": { mayConnect: true, providers: [provider] },
    "/api/bank-feeds": {
      connections: [
        {
          id: "f1",
          provider: "p1",
          institutionName: "High Street Bank",
          testMode: false,
          lastSyncedAt: "2026-12-04T00:00:00.000Z",
          lastError: null,
        },
      ],
    },
    "/api/bank-rules": {
      rules: [
        {
          id: "r1",
          name: "Rent",
          matchType: "contains",
          matchText: "HARBOUR RENT",
          direction: "out",
          minCents: null,
          maxCents: null,
          accountId: "a-rent",
          priority: 1,
          enabled: true,
          timesApplied: 6,
          lastAppliedAt: "2026-11-30T00:00:00.000Z",
        },
      ],
    },
    "/api/accounts": { accounts },
    "/api/reconciliations": {
      reconciliations: [
        {
          id: "rc1",
          accountId: "a-bank",
          statementDate: "2026-10-31T00:00:00.000Z",
          statementBalanceCents: 1_250_000,
          openingBalanceCents: 1_000_000,
          completedAt: "2026-11-03T00:00:00.000Z",
          completedByName: "Dana Reyes",
        },
      ],
    },
    "/api/bank-accounts": {
      bankAccounts: [accounts[0], { ...accounts[1], isBank: true }],
    },
    "/api/views": { views: [] },
    "/api/bank-transactions": {
      bankTransactions: lines,
      unmatchedCount: lines.length,
      total: lines.length,
    },
    "/api/bank-transactions/suggestions": {
      suggestions: [
        {
          bankTransactionId: "t1",
          amountCents: 48_000,
          date: "2026-12-01T00:00:00.000Z",
          candidates: [
            { kind: "bill", id: "b1", number: "SUP-1042", balanceDue: 48_000 },
            { kind: "recorded", id: "e1", number: null, balanceDue: 0 },
          ],
        },
      ],
      olderLinesWaiting: true,
    },
  };
}

const line = (over: Record<string, unknown>) => ({
  id: "t1",
  date: "2026-12-01T00:00:00.000Z",
  description: "KESTREL SUPPLIES",
  amountCents: -48_000,
  matchedEntryId: null,
  pending: false,
  bankAccountId: "a-bank",
  undoable: false,
  importedFrom: "november.csv",
  importedAt: "2026-12-02T00:00:00.000Z",
  ...over,
});

test("the bank screen shows the feed, the rules, and what is still waiting", async () => {
  server = serve(
    bankRoutes([
      line({}),
      line({
        id: "t2",
        description: "CARD SALE",
        amountCents: 9_900,
        pending: true,
        importedFrom: null,
      }),
      line({
        id: "t3",
        description: "HARBOUR RENT",
        matchedEntryId: "e9",
        undoable: true,
      }),
    ]),
  );
  const screen = await draw("accounting-banking");
  const text = screen.text();
  expect(text).toContain("High Street Bank");
  expect(text).toContain("Open Banking Link");
  expect(text).toContain("Banks in GB, IE");
  expect(text).toContain("HARBOUR RENT");
  expect(text).toContain("These look like they settle something");
  expect(text).toContain("Looking at your newest 500 unmatched lines");
  expect(text).toContain("Already recorded: a payment");
  expect(text).toContain("the bank still calls this provisional");
  expect(text).toContain("november.csv");
  expect(text).toContain("3 waiting of 3");
  expect(text).toContain("-$480.00");
  screen.stop();
});

test("a suggested bill settles the line it was suggested for", async () => {
  server = serve({
    ...bankRoutes([line({})]),
    "POST /api/bank-transactions/t1/match": {},
  });
  const screen = await draw("accounting-banking");
  await press("SUP-1042", screen.node);
  const sent = server.calls.find(
    (c) => c.path === "/api/bank-transactions/t1/match",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({ billId: "b1" });
  screen.stop();
});

test("a line is posted to the account chosen for it, and a posted one can be undone", async () => {
  server = serve({
    ...bankRoutes([
      line({}),
      line({
        id: "t3",
        description: "HARBOUR RENT",
        matchedEntryId: "e9",
        undoable: true,
      }),
    ]),
    "POST /api/bank-transactions/t1/categorise": {},
    "POST /api/bank-transactions/t3/uncategorise": {},
  });
  const screen = await draw("accounting-banking");
  const where = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Where to put KESTREL SUPPLIES"]',
  );
  if (!where) throw new Error("no account picker");
  choose(where, "a-rent");
  await press("Post", screen.node);
  const posted = server.calls.find(
    (c) => c.path === "/api/bank-transactions/t1/categorise",
  );
  expect(JSON.parse(posted?.body ?? "{}")).toEqual({ accountId: "a-rent" });

  await press("undo", screen.node);
  expect(
    server.calls.some(
      (c) => c.path === "/api/bank-transactions/t3/uncategorise",
    ),
  ).toBe(true);
  screen.stop();
});

test("a line from no named account asks which bank it left before posting", async () => {
  server = serve({
    ...bankRoutes([line({ bankAccountId: null })]),
    "/api/accounts": {
      accounts: accounts.map((a) =>
        a.id === "a-cash" ? { ...a, isBank: true } : a,
      ),
    },
  });
  const screen = await draw("accounting-banking");
  const where = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Where to put KESTREL SUPPLIES"]',
  );
  if (!where) throw new Error("no account picker");
  choose(where, "a-rent");
  // Two bank accounts, so Post waits until one is chosen.
  expect(Boolean(button("Post", screen.node))).toBe(false);
  const out = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Which bank account it came out of"]',
  );
  if (!out) throw new Error("no bank picker");
  choose(out, "a-bank");
  expect(Boolean(button("Post", screen.node))).toBe(true);
  screen.stop();
});

test("moving money between accounts sends both accounts and the amount in cents", async () => {
  server = serve({ ...bankRoutes([]), "POST /api/transfers": {} });
  const screen = await draw("accounting-banking");
  expect(screen.text()).toContain("No statement imported yet");
  const card = [...screen.node.querySelectorAll("h2, h3")]
    .find((h) => h.textContent === "Move money between accounts")
    ?.closest("section, div");
  const within = card?.parentElement ?? screen.node;
  choose(field<HTMLSelectElement>("From", within), "a-bank");
  choose(field<HTMLSelectElement>("To", within), "a-cash");
  type(field("Amount", within), "200");
  await press("Transfer", screen.node);
  const sent = server.calls.find((c) => c.path === "/api/transfers");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    fromAccountId: "a-bank",
    toAccountId: "a-cash",
    amountCents: 20_000,
  });
  screen.stop();
});

function budgetRoutes(budgets: unknown[]) {
  return {
    "/api/budgets": { budgets },
    "/api/accounts": { accounts },
    "/api/budgets/bg1/actuals": {
      budget: { id: "bg1", name: "Plan", year: 2026 },
      month: null,
      lines: [{ accountId: "a-rent", month: 1, amountCents: 100_000 }],
      rows: [
        {
          accountId: "a-rent",
          code: "6100",
          name: "Rent",
          budgetedCents: 1_200_000,
          actualCents: 1_100_000,
          varianceCents: 100_000,
        },
      ],
    },
  };
}

test("no budget says how to start one, and creating one sends its year", async () => {
  server = serve({ ...budgetRoutes([]), "POST /api/budgets": {} });
  const screen = await draw("accounting-budgets");
  expect(screen.text()).toContain("No budget yet");
  type(field("Name"), "Next year");
  type(field("Year"), "2027");
  await press("Create", screen.node);
  const sent = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Next year",
    year: 2027,
  });
  screen.stop();
});

test("a budget sets each account's figure against what was spent", async () => {
  server = serve({
    ...budgetRoutes([{ id: "bg1", name: "Plan", year: 2026 }]),
    "PUT /api/budgets/bg1/lines": {},
  });
  const screen = await draw("accounting-budgets");
  await settle();
  const text = screen.text();
  expect(text).toContain("Plan — 2026");
  expect(text).toContain("$12,000.00");
  expect(text).toContain("$11,000.00");
  const box = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Budget for Sales"]',
  );
  if (!box) throw new Error("no budget box");
  type(box, "500");
  await press("Save figures", screen.node);
  const sent = server.calls.find((c) => c.method === "PUT");
  // The year's stored line for rent stays; the new figure joins it.
  expect(JSON.parse(sent?.body ?? "{}").lines).toEqual([
    { accountId: "a-rent", month: 1, amountCents: 100_000 },
    { accountId: "a-sales", month: 0, amountCents: 50_000 },
  ]);
  screen.stop();
});

const van = {
  id: "fa1",
  name: "Delivery van",
  description: null,
  costCents: 3_000_000,
  salvageCents: 600_000,
  acquiredOn: "2025-01-15T00:00:00.000Z",
  method: "straight-line",
  lifeMonths: 60,
  rateBp: null,
  assetAccountId: "a-van",
  expenseAccountId: "a-dep",
  accumulatedAccountId: "a-acc",
  disposedOn: null,
  disposalProceedsCents: null,
  takenCents: 920_000,
  bookValueCents: 2_080_000,
  depreciatedThroughMonth: "2026-11",
};

test("the register says what each asset cost, what is taken and what it is worth", async () => {
  server = serve({
    "/api/fixed-assets": {
      assets: [
        van,
        {
          ...van,
          id: "fa2",
          name: "Laptop",
          method: "reducing-balance",
          rateBp: 2_500,
          disposedOn: "2026-06-01T00:00:00.000Z",
          disposalProceedsCents: 40_000,
          depreciatedThroughMonth: null,
        },
      ],
    },
    "/api/accounts": { accounts },
    "POST /api/fixed-assets/depreciate": { posted: 3, skipped: 1 },
  });
  const screen = await draw("accounting-assets");
  const text = screen.text();
  expect(text).toContain("straight line over 60 months");
  expect(text).toContain("reducing balance, 25");
  expect(text).toContain("$30,000.00");
  expect(text).toContain("$20,800.00");
  expect(text).toContain("for $400.00");
  await press("Catch up on depreciation", screen.node);
  expect(screen.text()).toContain(
    "3 months posted, 1 left — the period is closed",
  );
  screen.stop();
});

test("a sale below book value posts a loss and says so", async () => {
  server = serve({
    "/api/fixed-assets": { assets: [van] },
    "/api/accounts": { accounts },
    "POST /api/fixed-assets/fa1/dispose": { gainCents: 0, lossCents: 80_000 },
  });
  const screen = await draw("accounting-assets");
  await press("sold or scrapped", screen.node);
  expect(screen.text()).toContain(
    "Delivery van — worth $20,800.00 on the books",
  );
  type(field("Sold for"), "20000");
  choose(field<HTMLSelectElement>("Money went into"), "a-bank");
  choose(field<HTMLSelectElement>("Loss goes to"), "a-dep");
  await press("It has gone", screen.node);
  const sent = server.calls.find(
    (c) => c.path === "/api/fixed-assets/fa1/dispose",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    proceedsCents: 2_000_000,
    receivedIntoAccountId: "a-bank",
    gainLossAccountId: "a-dep",
  });
  expect(screen.text()).toContain(
    "Delivery van is gone — a loss of $800.00 posted.",
  );
  screen.stop();
});

test("a new asset shows what it costs a month before it is added", async () => {
  server = serve({
    "/api/fixed-assets": { assets: [] },
    "/api/accounts": { accounts },
    "POST /api/fixed-assets/schedule": {
      slices: [
        { month: "2026-12", amountCents: 50_000 },
        { month: "2027-01", amountCents: 50_000 },
      ],
      totalCents: 100_000,
    },
    "POST /api/fixed-assets": {},
  });
  const screen = await draw("accounting-assets");
  expect(screen.text()).toContain("Nothing on the books yet");
  await press("Add an asset", screen.node);
  type(field("What it is"), "Coffee machine");
  type(field("What it cost"), "1000");
  type(field("Bought on"), "2026-12-01");
  type(field("How many months it lasts"), "2");
  await settle();
  expect(screen.text()).toContain(
    "About $500.00 a month, 2 months, $1,000.00 in all.",
  );
  choose(field<HTMLSelectElement>("The asset account"), "a-van");
  choose(field<HTMLSelectElement>("Accumulated depreciation"), "a-acc");
  choose(field<HTMLSelectElement>("The expense"), "a-dep");
  await press("Add it", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/fixed-assets",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({
    name: "Coffee machine",
    costCents: 100_000,
    lifeMonths: 2,
    assetAccountId: "a-van",
    accumulatedAccountId: "a-acc",
    expenseAccountId: "a-dep",
  });
  screen.stop();
});

const aging = { current: 10_000, days30: 20_000, days60: 0, days90plus: 5_000 };

function reportRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/reports/tax-summary": {
      chargedCents: 90_000,
      reclaimedCents: 30_000,
      dueCents: 60_000,
    },
    "/api/reports/vat-return": {
      boxes: {
        vatDueSales: 90_000,
        vatDueAcquisitions: 0,
        totalVatDue: 90_000,
        vatReclaimedCurrPeriod: 30_000,
        netVatDue: 60_000,
        totalValueSalesExVAT: 450_000,
        totalValuePurchasesExVAT: 150_000,
        totalValueGoodsSuppliedExVAT: 0,
        totalAcquisitionsExVAT: 0,
      },
      asSubmitted: {},
      notCovered: [
        "Boxes 2, 8 and 9 are for trade with the EU and are not filled in.",
      ],
    },
    "/api/reports/by-category": {
      income: [
        {
          accountId: "a-sales",
          code: "4000",
          name: "Sales",
          balanceCents: 450_000,
        },
      ],
      expenses: [],
    },
    "/api/reports/accounts-payable": {
      bills: [
        {
          id: "b1",
          number: "SUP-1042",
          vendorName: "Kestrel Supplies",
          dueDate: "2026-11-01T00:00:00.000Z",
          balanceDue: 20_000,
          ageDays: 34,
        },
      ],
      aging,
      totalCents: 35_000,
      notice: "Two bills in euros are shown at today's rate.",
    },
    "/api/reports/accounts-receivable": {
      invoices: [
        {
          invoiceId: "i1",
          number: "INV-0007",
          customerName: "Harbour Bakery",
          currency: "USD",
          dueDate: "2026-10-01T00:00:00.000Z",
          balanceDue: 5_000,
          ageDays: 65,
        },
      ],
      aging,
      totalCents: 35_000,
      notice: null,
    },
    "/api/reports/cash-flow": {
      inCents: 500_000,
      outCents: 320_000,
      netCents: 180_000,
    },
    "/api/reports/trial-balance": {
      accounts: [
        {
          code: "1000",
          name: "Checking",
          type: "asset",
          debitCents: 500_000,
          creditCents: 0,
          netCents: 500_000,
        },
        {
          code: "4000",
          name: "Sales",
          type: "income",
          debitCents: 0,
          creditCents: 500_000,
          netCents: -500_000,
        },
      ],
      debitCents: 500_000,
      creditCents: 500_000,
      balanced: true,
    },
    ...over,
  };
}

test("the reports add up tax, cash, the trial balance and who owes whom", async () => {
  server = serve(reportRoutes());
  const screen = await draw("accounting-reports");
  const text = screen.text();
  expect(text).toContain("Charged on sales");
  expect(text).toContain("$600.00");
  expect(text).toContain("Net VAT to pay or reclaim");
  expect(text).toContain("Boxes 2, 8 and 9");
  expect(text).toContain("No expenses in this period.");
  expect(text).toContain("$1,800.00");
  expect(text).toContain("The two sides agree");
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("Kestrel Supplies");
  expect(text).toContain("Two bills in euros are shown at today's rate.");
  // The export carries the dates on screen.
  const link = screen.node.querySelector<HTMLAnchorElement>(
    'a[href^="/api/reports/export.csv"]',
  );
  expect(link?.getAttribute("href")).toContain("from=");
  screen.stop();
});

test("an unbalanced trial balance and an empty period are each said plainly", async () => {
  server = serve(
    reportRoutes({
      "/api/reports/trial-balance": {
        accounts: [],
        debitCents: 0,
        creditCents: 0,
        balanced: true,
      },
      "/api/reports/accounts-payable": {
        bills: [],
        aging: { current: 0, days30: 0, days60: 0, days90plus: 0 },
        totalCents: 0,
        notice: null,
      },
      "/api/reports/tax-summary": new Refusal(
        500,
        "The tax report could not be built.",
      ),
    }),
  );
  const screen = await draw("accounting-reports");
  expect(screen.text()).toContain("Nothing posted in these dates");
  expect(screen.text()).toContain("Nothing outstanding");
  expect(screen.text()).toContain("The tax report could not be built.");
  screen.stop();

  server.restore();
  server = serve(
    reportRoutes({
      "/api/reports/trial-balance": {
        accounts: [
          {
            code: "1000",
            name: "Checking",
            type: "asset",
            debitCents: 100,
            creditCents: 0,
            netCents: 100,
          },
        ],
        debitCents: 100,
        creditCents: 0,
        balanced: false,
      },
    }),
  );
  const again = await draw("accounting-reports");
  expect(again.text()).toContain("The two sides do not agree.");
  again.stop();
});

function taxRoutes(over: Record<string, unknown> = {}) {
  return {
    // Asked once per status; the bill is open, so only that answer holds it.
    "/api/bills": (_call: unknown, url: URL) => ({
      bills: ["open", null].includes(url.searchParams.get("status"))
        ? [bill({})]
        : [],
    }),
    "/api/payees": {
      maySend: true,
      payees: [
        {
          id: "py1",
          name: "Kestrel Supplies",
          kind: "business",
          accountLast4: "4321",
        },
      ],
    },
    "/api/bank-payments": {
      payments: [
        {
          id: "bp1",
          payeeId: "py1",
          amountCents: 12_000,
          description: "October timber",
          status: "failed",
          expectedAt: null,
          lastError: "the bank refused the routing number",
          createdAt: "2026-11-20T00:00:00.000Z",
        },
      ],
      schedules: [
        {
          id: "ps1",
          payeeId: "py1",
          amountCents: 50_000,
          description: "Rent",
          every: "month",
          startsOn: "2026-12-01T00:00:00.000Z",
          active: true,
        },
      ],
    },
    "/api/bank-feeds": {
      connections: [
        {
          id: "f1",
          provider: "p1",
          institutionName: "High Street Bank",
          testMode: false,
          lastSyncedAt: null,
          lastError: null,
        },
      ],
    },
    "/api/bank-feeds/providers": { providers: [provider] },
    "/api/bank-accounts": { bankAccounts: [accounts[0]] },
    "/api/bills/vendors": { vendors: [{ id: "v1", name: "Kestrel Supplies" }] },
    // A business in the US, which is who the 1099s are for.
    "/api/_meta": { countryCode: "US", taxRegimes: ["us-sales-tax"] },
    "/api/contractors": {
      contractors: [
        {
          contactId: "v1",
          reportable: true,
          legalName: "Kestrel Supplies LLC",
          entityType: "llc",
          hasTaxId: true,
          taxIdLast4: "6789",
          addressLine1: "1 Main St",
          addressLine2: null,
          city: "Austin",
          region: "TX",
          postalCode: "78701",
        },
      ],
    },
    "/api/reports/1099": {
      thresholdCents: 60_000,
      rows: [
        {
          contactId: "v1",
          legalName: "Kestrel Supplies LLC",
          taxIdLast4: "6789",
          totalCents: 250_000,
          withheldCents: 0,
          excludedCents: 3_000,
          reportable: true,
          missing: [],
        },
      ],
    },
    "/api/year-end": {
      closes: [{ id: "y1", endsOn: "2025-12-31T00:00:00.000Z" }],
      lastClosedOn: "2025-12-31",
    },
    "/api/accounting/period": { closedThrough: "2026-06-30" },
    "/api/invoicing/taxes": { taxes: [purchaseTax] },
    "/api/accounting/currencies": {
      baseCurrency: "USD",
      rates: [
        {
          id: "r1",
          code: "EUR",
          rateMicro: 1_085_000,
          asOf: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
    "/api/accounting/taxes/presets": {
      regimes: ["us", "uk"],
      presets: {
        uk: [
          {
            name: "Standard rate",
            ratePpm: 200_000,
            rateBp: 2_000,
            categoryCode: "S",
            description: "Most things",
            recoverable: true,
          },
        ],
        us: [
          {
            name: "Sales Tax",
            ratePpm: 0,
            rateBp: 0,
            categoryCode: "S",
            description: "Set your state and local rate",
            recoverable: false,
          },
        ],
      },
    },
    ...over,
  };
}

test("tax and currency gathers payments, 1099s, the year end and the rates", async () => {
  server = serve(taxRoutes());
  const screen = await draw("accounting-tax");
  const text = screen.text();
  expect(text).toContain("Kestrel Supplies ····4321");
  expect(text).toContain("$500.00 to Kestrel Supplies");
  expect(text).toContain("failed — the bank refused the routing number");
  expect(text).toContain("Kestrel Supplies LLC");
  expect(text).toContain("••• 6789");
  expect(text).toContain("$2,500.00");
  expect(text).toContain("Closed to");
  expect(text).toContain("Everything on or before");
  // A US business is shown the US rates first, not the UK's.
  expect(text).toContain("Set your state and local rate");
  expect(text).not.toContain("Standard rate");
  expect(text).toContain("the books are kept in USD");
  expect(text).toContain("1.085000");
  screen.stop();
});

/*
 * The 1099s are US paperwork. A business in York was offered them beside
 * its VAT.
 */
test("a UK-only business is not offered the US contractor forms", async () => {
  server = serve({
    ...taxRoutes(),
    "/api/_meta": { countryCode: "GB", taxRegimes: ["uk-vat"] },
  });
  const screen = await draw("accounting-tax");
  const text = screen.text();
  expect(text).toContain("Closed to");
  expect(text).not.toContain("Contractors and 1099s");
  screen.stop();
});

test("sending a payment says how much to whom before anything leaves", async () => {
  server = serve({ ...taxRoutes(), "POST /api/bank-payments": {} });
  const screen = await draw("accounting-tax");
  choose(field<HTMLSelectElement>("Pay"), "py1");
  choose(field<HTMLSelectElement>("From"), "f1");
  type(field("Account"), "acct-1");
  type(field("Amount"), "75");
  type(field("What it is for"), "Timber");
  await press("Continue", screen.node);
  expect(screen.text()).toContain(
    "Send $75.00 to Kestrel Supplies, account ending 4321.",
  );
  await press("Send it", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/bank-payments",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({
    payeeId: "py1",
    connectionId: "f1",
    fromAccountReference: "acct-1",
    amountCents: 7_500,
    description: "Timber",
  });
  screen.stop();
});

test("somebody who may not send payments is told who does", async () => {
  server = serve(taxRoutes({ "/api/payees": { maySend: false, payees: [] } }));
  const screen = await draw("accounting-tax");
  expect(screen.text()).toContain("An administrator sends payments.");
  screen.stop();
});

/**
 * A retired rate is on the screen, with its way back.
 *
 * Only rates in use were listed, so one retired by mistake looked deleted and
 * "Add these rates" would not add it again.
 */
test("a retired rate is listed and can be brought back", async () => {
  server = serve({
    ...taxRoutes({
      "/api/invoicing/taxes": {
        taxes: [
          purchaseTax,
          { ...purchaseTax, id: "tx2", name: "QST 9.975%", active: false },
        ],
      },
    }),
    "PATCH /api/invoicing/taxes/tx2": {},
  });
  const screen = await draw("accounting-tax");
  expect(screen.text()).toContain("Retired rates");
  const back = screen.node.querySelector<HTMLElement>(
    '[aria-label="Bring back the QST 9.975% rate"]',
  );
  await act(async () => back?.click());
  const sent = server.calls.find(
    (c) => c.method === "PATCH" && c.path === "/api/invoicing/taxes/tx2",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({ active: true });
  screen.stop();
});

test("a regime's rates, a currency rate and the closing date each send what was set", async () => {
  server = serve({
    ...taxRoutes({ "/api/accounting/period": { closedThrough: null } }),
    "POST /api/accounting/taxes/presets": {},
    "POST /api/accounting/currencies": {},
    "PUT /api/accounting/period": {},
    "PATCH /api/accounting/taxes/tx1": {},
  });
  const screen = await draw("accounting-tax");
  expect(screen.text()).toContain("Nothing is closed.");
  await press("Add these rates", screen.node);
  expect(
    JSON.parse(
      server.calls.find(
        (c) =>
          c.path === "/api/accounting/taxes/presets" && c.method === "POST",
      )?.body ?? "{}",
    ),
  ).toEqual({ regime: "us" });

  type(field("Currency"), "eur");
  type(field("1 unit is worth (USD)"), "1.1");
  await press("Record rate", screen.node);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/accounting/currencies",
      )?.body ?? "{}",
    ),
  ).toEqual({ code: "EUR", rateMicro: 1_100_000 });

  type(field("Closed through"), "2026-09-30");
  await press("Close to this date", screen.node);
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PUT")?.body ?? "{}"),
  ).toEqual({ closedThrough: "2026-09-30" });

  const withheld = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="State tax is withheld"]',
  );
  await act(async () => withheld?.click());
  await settle();
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PATCH")?.body ?? "{}"),
  ).toEqual({ withholding: true });
  screen.stop();
});

test("closing a year shows what it comes to, then closes it", async () => {
  server = serve({
    ...taxRoutes(),
    "POST /api/year-end/preview": { retainedCents: -125_000 },
    "POST /api/year-end/close": {},
    "POST /api/year-end/reopen": {},
  });
  const screen = await draw("accounting-tax");
  type(field("Last day of the year"), "2026-12-31");
  await settle();
  await settle();
  expect(screen.text()).toContain(
    "$1,250.00 would come off what the business has kept.",
  );
  await press("Close the year", screen.node);
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/year-end/close")?.body ?? "{}",
    ),
  ).toEqual({ endsOn: "2026-12-31" });
  await press("reopen", screen.node);
  expect(server.calls.some((c) => c.path === "/api/year-end/reopen")).toBe(
    true,
  );
  screen.stop();
});

test("a contractor's details are saved without sending back a number nobody typed", async () => {
  server = serve({ ...taxRoutes(), "PUT /api/contractors/v1": {} });
  const screen = await draw("accounting-tax");
  await press("details", screen.node);
  type(field("City"), "Dallas");
  await press("Save", screen.node);
  const sent = JSON.parse(
    server.calls.find((c) => c.method === "PUT")?.body ?? "{}",
  );
  expect(sent).toMatchObject({
    legalName: "Kestrel Supplies LLC",
    city: "Dallas",
  });
  expect("taxId" in sent).toBe(false);
  screen.stop();
});

test("a receipt is attached as a file, and an attached one can come off", async () => {
  server = serve({
    ...billRoutes([
      bill({}),
      bill({ id: "b3", number: "SUP-1043", receiptFileKey: "r/1.jpg" }),
    ]),
    "POST /api/bills/b1/receipt": {},
    "DELETE /api/bills/b3/receipt": {},
  });
  const screen = await draw("accounting-bills");
  const picker =
    screen.node.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("no file input");
  const key =
    Object.keys(picker).find((k) => k.startsWith("__reactProps$")) ?? "";
  const props = (
    picker as unknown as Record<string, { onChange: (e: unknown) => void }>
  )[key];
  const file = new File(["receipt"], "receipt.jpg", { type: "image/jpeg" });
  await act(async () =>
    props?.onChange({ target: { files: [file], value: "" } }),
  );
  await settle();
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/bills/b1/receipt",
  );
  expect(sent).toBeDefined();

  expect(
    screen.node.querySelector('a[href="/api/bills/b3/receipt"]'),
  ).not.toBeNull();
  await press("remove", screen.node);
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/bills/b3/receipt",
    ),
  ).toBe(true);
  screen.stop();
});

const schedule = (over: Record<string, unknown>) => ({
  id: "rp1",
  name: null,
  contactId: "c1",
  interval: "monthly",
  intervalCount: 1,
  nextRunAt: "2027-01-01T00:00:00.000Z",
  endsOn: "2027-12-31T00:00:00.000Z",
  autoSend: true,
  active: true,
  generatedCount: 4,
  lastGeneratedAt: "2026-12-01T00:00:00.000Z",
  templateInvoiceId: "i1",
  templateNumber: "INV-0007",
  templateTotalCents: 90_000,
  currency: "USD",
  contactName: "Harbour Bakery",
  ...over,
});

test("each schedule says how often, what next, and what it bills", async () => {
  server = serve({
    "/api/invoicing/recurring": {
      profiles: [
        schedule({}),
        schedule({
          id: "rp2",
          name: "Window cleaning",
          interval: "weekly",
          intervalCount: 2,
          active: false,
          endsOn: null,
          templateInvoiceId: null,
          templateNumber: null,
          templateTotalCents: null,
          lastGeneratedAt: null,
        }),
      ],
    },
    "PATCH /api/invoicing/recurring/rp1": {},
    "DELETE /api/invoicing/recurring/rp2": {},
  });
  const screen = await draw("recurring");
  const text = screen.text();
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("Every month");
  expect(text).toContain("Every 2 weeks");
  expect(text).toContain("Paused");
  expect(text).toContain("Set up by hand");
  expect(text).toContain("$900.00");
  expect(text).toContain("INV-0007");

  await press("Pause", screen.node);
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PATCH")?.body ?? "{}"),
  ).toEqual({ active: false });

  const deletes = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Delete",
  );
  await act(async () => deletes[1]?.click());
  await press("Delete the schedule");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/invoicing/recurring/rp2",
    ),
  ).toBe(true);
  screen.stop();
});

test("a new schedule copies the invoice picked, as often as asked", async () => {
  server = serve({
    "/api/invoicing/recurring": { profiles: [] },
    "/api/invoices": {
      invoices: [
        { id: "i1", number: "INV-0007", totalCents: 90_000, contactId: "c1" },
      ],
      total: 140,
    },
    "POST /api/invoicing/recurring": {},
  });
  const screen = await draw("recurring");
  expect(screen.text()).toContain("Nothing repeats yet");
  await press("New schedule");
  expect(screen.text()).toContain("Showing 1 of 140.");
  choose(field<HTMLSelectElement>("Invoice to repeat"), "i1");
  type(field("How often"), "3");
  const period = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Period"]',
  );
  if (!period) throw new Error("no period");
  choose(period, "quarterly");
  type(field("First one"), "2027-01-01");
  await press("Set it up", screen.node);
  expect(
    JSON.parse(server.calls.find((c) => c.method === "POST")?.body ?? "{}"),
  ).toEqual({
    templateInvoiceId: "i1",
    interval: "quarterly",
    intervalCount: 3,
    nextRunAt: "2027-01-01",
    endsOn: null,
    autoSend: false,
  });
  screen.stop();
});

test("a refused schedule list says so rather than showing none", async () => {
  server = serve({
    "/api/invoicing/recurring": new Refusal(403, "You may not see schedules."),
  });
  const screen = await draw("recurring");
  expect(screen.text()).toContain("You may not see schedules.");
  expect(screen.text()).not.toContain("Nothing repeats yet");
  screen.stop();
});
