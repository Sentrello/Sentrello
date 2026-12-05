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
  type Routes,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-subscriptions/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The subscriptions module's screens: who is subscribed and what they pay,
 * the plans, tonight's billing run, the people being chased for a failed
 * payment, the trends, and the settings that decide how all of it behaves.
 *
 * The module's own tests reach its routes. These read the screens back the
 * way a business does — the monthly figure, who is giving notice, what a
 * plan change will cost before it is made — and what each button sends.
 */
let server = serve({});
afterEach(() => server.restore());

function subscription(over: Record<string, unknown>) {
  return {
    id: "s1",
    name: null,
    contactId: "c1",
    customerName: "Harbour Bakery",
    customerEmail: "owner@harbour.test",
    planItemId: "p1",
    planName: "Support",
    quantity: 2,
    unitPriceCents: 4_500,
    currency: "USD",
    interval: "monthly",
    intervalCount: 1,
    status: "active",
    active: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    trialEndsAt: null,
    nextRunAt: "2026-12-20T00:00:00.000Z",
    cancelAt: null,
    cancelledAt: null,
    generatedCount: 11,
    lastGeneratedAt: null,
    autoSend: true,
    externalRef: null,
    discountKind: null,
    lastDiscount: null,
    discountFollows: null,
    discountValue: null,
    discountPeriods: null,
    discountPerPeriodCents: null,
    listUnitPriceCents: 4_500,
    optedOut: false,
    planOptedOut: false,
    cardBrand: "visa",
    cardLast4: "4242",
    ...over,
  };
}

const plan = {
  id: "p1",
  name: "Support",
  description: null,
  unitPriceCents: 4_500,
  billingInterval: "monthly",
  billingIntervalCount: 1,
  active: true,
  autoCollect: true,
};

function base(rows: unknown[], extra: Routes = {}): Routes {
  return {
    "/api/subscriptions": {
      subscriptions: rows,
      monthlyRecurringCents: 19_000,
    },
    "/api/subscriptions/plans": { plans: [plan] },
    "/api/subscriptions/settings": { allowPause: true },
    "/api/profile/columns": { columns: {} },
    "/api/contacts": {
      contacts: [{ id: "c9", name: "Kestrel Media", email: null }],
      total: 1,
    },
    ...extra,
  };
}

test("the header counts who pays, who is leaving and who is in trouble", async () => {
  server = serve(
    base([
      subscription({ id: "a" }),
      subscription({
        id: "b",
        customerName: "Ade Brook",
        cancelAt: "2027-01-01T00:00:00.000Z",
        cardLast4: null,
      }),
      subscription({
        id: "c",
        customerName: "Sol Reyes",
        status: "past_due",
        optedOut: true,
      }),
      subscription({ id: "d", customerName: "Ivy Lane", status: "trialing" }),
    ]),
  );
  const screen = await draw("subscriptions");
  const text = screen.text();
  expect(text).toContain("$190.00");
  // Two seats at $45 is $90 each time.
  expect(text).toContain("$90.00");
  expect(text).toContain("card ····4242");
  expect(text).toContain("no card yet");
  expect(text).toContain("by invoice");
  expect(text).toContain("every month");
  expect(text).toContain("Keep them");
  expect(
    screen.node.querySelector('[aria-label="Pause Harbour Bakery"]'),
  ).not.toBeNull();
  screen.stop();
});

test("nobody subscribed says what a subscription does", async () => {
  server = serve(base([]));
  const screen = await draw("subscriptions-list");
  expect(screen.text()).toContain("Nobody is subscribed yet");
  screen.stop();
});

test("subscribing sends the customer, the plan and the seats", async () => {
  server = serve(base([], { "POST /api/subscriptions": {} }));
  const screen = await draw("subscriptions");
  expect(button("Subscribe", screen.node)?.disabled).toBe(true);
  choose(field<HTMLSelectElement>("Customer"), "c9");
  choose(field<HTMLSelectElement>("Plan"), "p1");
  type(field("Seats"), "3");
  type(field("Starts"), "2027-01-01");
  await press("Subscribe", screen.node);
  const sent = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    contactId: "c9",
    planItemId: "p1",
    trialEndsAt: null,
    startsOn: "2027-01-01",
    quantity: 3,
  });
  screen.stop();
});

test("pause, cancel and stop now each patch the subscription with their action", async () => {
  server = serve(
    base([subscription({})], { "PATCH /api/subscriptions/s1": {} }),
  );
  const screen = await draw("subscriptions");
  await press("Pause", screen.node);
  await press("Cancel", screen.node);
  await press("Stop now", screen.node);
  const bodies = server.calls
    .filter((c) => c.method === "PATCH")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(bodies).toEqual([
    { action: "pause" },
    { action: "cancel" },
    { action: "cancel", immediately: true },
  ]);
  screen.stop();
});

test("a subscriber opened shows the next invoice, what was billed, and a change's price first", async () => {
  server = serve(
    base([subscription({})], {
      "/api/subscriptions/s1/invoices": {
        invoices: [
          {
            id: "i1",
            number: "INV-0040",
            status: "paid",
            issueDate: "2026-11-20T00:00:00.000Z",
            totalCents: 9_000,
            currency: "USD",
          },
        ],
        total: 1,
      },
      "/api/subscriptions/s1/next-invoice": {
        next: {
          profileId: "s1",
          name: "Support",
          currency: "USD",
          period: { from: "2026-12-20", to: "2027-01-20" },
          money: { subtotalCents: 9_000, taxCents: 720, totalCents: 9_720 },
          says: "Billed on Dec 20.",
          outcome: "bill",
          usage: [
            {
              meter: "API calls",
              quantities: [{ unit: "call", label: "Calls", quantity: 1 }],
              amountCents: 0,
              workings: [{ tier: 1 }],
              from: "2026-11-20",
              to: "2026-12-20",
              billing: false,
              says: "under the minimum",
              settles: "subscription",
            },
          ],
        },
      },
      "/api/subscriptions/autopay": {
        processor: { configured: true, provider: "card", mode: "test" },
      },
      "/api/subscriptions/meters": { meters: [] },
      "/api/subscriptions/s1/readings": { readings: [], total: 0 },
      "POST /api/subscriptions/s1/plan-change/quote": {
        quote: {
          when: "immediate",
          currency: "USD",
          period: {
            start: "2026-11-20",
            end: "2026-12-20",
            daysTotal: 30,
            daysRemaining: 15,
          },
          unusedCents: 4_500,
          newChargeCents: 6_750,
          netCents: 2_250,
          taxCents: 180,
          totalCents: 2_430,
          chargeNowCents: 2_430,
          creditNowCents: 0,
          renewal: { onDate: "2026-12-20", totalCents: 14_580 },
          says: ["The new price starts today."],
        },
      },
      "PATCH /api/subscriptions/s1": {},
    }),
  );
  const screen = await draw("subscriptions");
  await press("Harbour Bakery", screen.node);
  await settle();
  let text = screen.text();
  expect(text).toContain("$97.20");
  expect(text).toContain("Including $7.20 tax.");
  expect(text).toContain("API calls — 1 call so far");
  expect(text).toContain("under the minimum");
  expect(text).toContain("Billed so far — 1 invoice");
  expect(text).toContain("INV-0040");

  // The subscriber's own seats, below the new-subscription form's.
  const seats = [...screen.node.querySelectorAll("label")]
    .filter((l) => l.querySelector("span")?.textContent === "Seats")
    .at(-1)
    ?.querySelector("input");
  if (!seats) throw new Error("no seats box on the subscriber");
  type(seats, "3");
  await press("Quote this change", screen.node);
  await settle();
  text = screen.text();
  expect(text).toContain("$24.30 to pay today");
  expect(text).toContain("New terms, 15 of 30 days");
  await press("Confirm and charge", screen.node);
  const patched = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(patched?.body ?? "{}")).toEqual({
    unitPriceCents: 4_500,
    quantity: 3,
    expectTotalCents: 2_430,
  });
  screen.stop();
});

test("a new plan sends its price in cents and its period", async () => {
  server = serve(
    base([], {
      "/api/invoicing/items": { items: [] },
      "/api/invoicing/taxes": {
        taxes: [
          {
            id: "qst",
            name: "QST",
            rateBp: 998,
            ratePpm: 99_750,
            active: true,
          },
        ],
      },
      "/api/subscriptions/meters": { meters: [] },
      "POST /api/subscriptions/plans": {},
    }),
  );
  const screen = await draw("subscriptions-plans");
  // Quebec's rate, to the millionth, not rounded to basis points.
  expect(screen.text()).toContain("QST (9.975%)");
  expect(screen.text()).toContain("Support");
  type(field("Plan"), "Hosting");
  type(field("Price"), "19.99");
  choose(field<HTMLSelectElement>("Billed"), "yearly");
  choose(field<HTMLSelectElement>("Tax"), "qst");
  await press("Add plan", screen.node);
  const sent = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Hosting",
    unitPriceCents: 1_999,
    billingInterval: "yearly",
    taxDefinitionId: "qst",
  });
  await press("Withdraw", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/subscriptions/plans/p1",
    }),
  );
  screen.stop();
});

test("tonight's run adds up and names the one that cannot be billed", async () => {
  const invoice = (from: string, cents: number) => ({
    from,
    to: from,
    issueDate: from,
    dueDate: from,
    money: { totalCents: cents },
  });
  server = serve(
    base([], {
      "/api/subscriptions/tonight": {
        run: [
          {
            profileId: "a",
            name: "Harbour Bakery — Support",
            currency: "USD",
            period: null,
            money: null,
            says: "Two missed periods.",
            outcome: "bill",
            usage: [],
            invoices: [
              invoice("2026-10-20", 9_000),
              invoice("2026-11-20", 9_000),
            ],
            more: 0,
          },
          {
            profileId: "b",
            name: "Sol Reyes — Support",
            currency: "USD",
            period: null,
            money: null,
            says: "No tax rate for this customer's state.",
            outcome: "refuse",
            usage: [],
            invoices: [],
            more: 0,
          },
        ],
      },
    }),
  );
  const screen = await draw("subscriptions-tonight");
  const text = screen.text();
  expect(text).toContain("2 invoices tonight, $180.00 in all.");
  expect(text).toContain("1 cannot be billed");
  expect(text).toContain("It missed 2 periods");
  expect(text).toContain("No tax rate for this customer's state.");
  screen.stop();
});

test("nothing due tonight says when billing happens", async () => {
  server = serve(base([], { "/api/subscriptions/tonight": { run: [] } }));
  const screen = await draw("subscriptions-tonight");
  expect(screen.text()).toContain("Nothing is due today");
  screen.stop();
});

test("payment trouble lists who owes what, and chasing retries by subscription", async () => {
  server = serve(
    base([], {
      "/api/subscriptions/dunning": {
        dunning: [
          {
            id: "d1",
            profileId: "s1",
            state: "collecting",
            startedAt: "2026-11-01T00:00:00.000Z",
            nextAttemptAt: "2026-12-08T00:00:00.000Z",
            attempts: [
              { kind: "notice", at: "2026-11-01T00:00:00.000Z", emailed: true },
            ],
            customerName: "Harbour Bakery",
            customerEmail: null,
            planName: "Support",
            subscriptionStatus: "past_due",
            invoiceNumber: "INV-0041",
            totalCents: 9_000,
            currency: "USD",
            balanceDueCents: 9_000,
          },
          {
            id: "d2",
            profileId: "s2",
            state: "exhausted",
            startedAt: "2026-10-01T00:00:00.000Z",
            nextAttemptAt: null,
            attempts: [],
            customerName: "Ade Brook",
            customerEmail: "ade@example.test",
            planName: "Support",
            subscriptionStatus: "paused",
            invoiceNumber: "INV-0030",
            totalCents: 9_000,
            currency: "USD",
            balanceDueCents: 0,
          },
        ],
        total: 2,
      },
      "POST /api/subscriptions/s1/dunning/retry": { outcome: "retried" },
    }),
  );
  const screen = await draw("subscriptions-dunning");
  const text = screen.text();
  expect(text).toContain("no email — nothing can be sent");
  expect(text).toContain("INV-0041");
  expect(text).toContain("notice");
  expect(text).toContain("paid — can resume");
  expect(button("Resume billing", screen.node)).toBeDefined();
  await press("Chase now", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/subscriptions/s1/dunning/retry",
    }),
  );
  screen.stop();
});

test("the trends show churn as a rate and lifetime value only once earned", async () => {
  server = serve(
    base([], {
      "/api/subscriptions/analytics": {
        months: [
          {
            month: "2026-10",
            baseAtStart: 0,
            started: 4,
            churned: 0,
            churnPpm: null,
            billedCents: 18_000,
          },
          {
            month: "2026-11",
            baseAtStart: 4,
            started: 1,
            churned: 1,
            churnPpm: 250_000,
            billedCents: 22_500,
          },
        ],
        cohorts: [{ month: "2026-10", size: 4, retained: [4, 3, null] }],
        ltv: { averageCents: 13_500, endedCount: 1 },
      },
    }),
  );
  const screen = await draw("subscriptions-trends");
  const text = screen.text();
  expect(text).toContain("Churn in 2026-11");
  expect(text).toContain("25.0%");
  expect(text).toContain("$135.00");
  expect(text).toContain("Averaged over 1 ended subscription —");
  expect(text).toContain("$225.00");
  expect(text).toContain("75%");
  screen.stop();
});

test("a trends request the server refuses says why", async () => {
  server = serve(
    base([], {
      "/api/subscriptions/analytics": new Refusal(
        403,
        "this needs subscriptions: read",
      ),
    }),
  );
  const screen = await draw("subscriptions-trends");
  expect(screen.text()).toContain("this needs subscriptions: read");
  screen.stop();
});

test("settings turn pausing on and save the chasing schedule", async () => {
  server = serve(
    base([], {
      "/api/subscriptions/settings": { allowPause: false },
      "PUT /api/subscriptions/settings": {},
      "/api/subscriptions/dunning/settings": {
        settings: { startAfterDays: 3, retryDays: [3, 7, 14] },
      },
      "PUT /api/subscriptions/dunning/settings": {},
      "/api/subscriptions/proration/settings": { policy: "immediate" },
    }),
  );
  const screen = await draw("subscriptions-settings");
  expect(screen.text()).toContain("Chasing a failed payment");
  const pause = screen.node.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (!pause) throw new Error("no pausing box");
  await act(async () => pause.click());
  await settle();
  const put = server.calls.find(
    (c) => c.method === "PUT" && c.path === "/api/subscriptions/settings",
  );
  expect(JSON.parse(put?.body ?? "{}")).toEqual({ allowPause: true });

  type(field("Then chase on days"), "2, 5");
  const save = [...screen.node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim().startsWith("Save") && !b.disabled,
  );
  await press(save?.textContent?.trim() ?? "Save", screen.node);
  const dunning = server.calls.find(
    (c) =>
      c.method === "PUT" && c.path === "/api/subscriptions/dunning/settings",
  );
  expect(JSON.parse(dunning?.body ?? "{}")).toEqual({
    startAfterDays: 3,
    retryDays: [2, 5],
  });
  screen.stop();
});
