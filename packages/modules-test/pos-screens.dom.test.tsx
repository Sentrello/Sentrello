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
} from "./module-screen";

installRuntime();
await import("../modules/mod-pos/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The till's screens away from the counter: the pass, the shift list, tips
 * and service charge, the codes people sign in with, and the switch that
 * turns the whole till into a rehearsal.
 *
 * Read back as the person running the night reads them — who is owed what,
 * whether a drawer counted out, what a chef has still to cook — and by what
 * each button sends, because the module's own tests reach only its routes.
 */
let server = serve({});
afterEach(() => server.restore());

/** The confirming button in the dialog a ConfirmButton has just opened. */
async function confirm(label: string) {
  const open = document.querySelector("dialog[open]");
  if (!open) throw new Error(`no dialog open to say ${label}`);
  await press(label, open);
}

/** The card under a heading, so two fields called "Name" can be told apart. */
function section(title: string): HTMLElement {
  const heading = [...document.querySelectorAll("h2, h3")].find(
    (h) => h.textContent?.trim() === title,
  );
  let at = heading?.parentElement ?? null;
  while (at && !at.querySelector("label, li, table")) at = at.parentElement;
  if (!at) throw new Error(`no section headed ${title}`);
  return at;
}

/** Presses the control a screen names for somebody who cannot see it. */
async function pressNamed(name: string) {
  const found = document.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  if (!found) throw new Error(`nothing named ${name}`);
  await act(async () => found.click());
  await act(async () => {
    await new Promise((done) => setTimeout(done, 40));
  });
}

const minutesAgo = (n: number) =>
  new Date(Date.now() - n * 60_000).toISOString();

const tillSettings = {
  settings: {
    staffDiscountMaxPct: 10,
    staffDiscountMaxCents: null,
    servingPrompt: null,
    splitAllowed: true,
    voidMadeNeedsManager: true,
    notePresets: ["No onion"],
    splitMaxWays: null,
    sandbox: false,
    tipsEnabled: true,
    tipBase: "subtotal",
    tipPresetsBp: [1800, 2000, 2500],
    tipShares: [
      { to: "server", bp: 8000 },
      { to: "kitchen", bp: 2000 },
    ],
    serviceChargeEnabled: false,
    serviceChargeBp: 1800,
    serviceChargeMinGuests: 6,
    serviceChargeNote: "18% on parties of six or more.",
    serviceChargeTaxable: true,
  },
  currency: "USD",
  locale: "en-US",
  mayApprove: true,
  cashRoundingCents: 0,
};

test("the pass shows each chit by its table, and On moves a line along", async () => {
  server = serve({
    "/api/pos/pass": {
      chits: [
        {
          ticketId: "t1",
          round: 2,
          firedAt: minutesAgo(12),
          terminalId: "Bar",
          firedByName: "Dana",
          lines: [
            {
              id: "f1",
              lineId: "l1",
              quantity: 2,
              name: "Burger",
              note: "No onion",
              startedAt: null,
              readyAt: null,
            },
          ],
        },
        {
          ticketId: "t2",
          round: 1,
          firedAt: minutesAgo(3),
          terminalId: null,
          firedByName: null,
          lines: [
            {
              id: "f2",
              lineId: "l2",
              quantity: -1,
              name: "Soup",
              note: null,
              startedAt: null,
              readyAt: null,
            },
          ],
        },
      ],
      tickets: [
        { id: "t1", number: "1042", label: "Table 4" },
        { id: "t2", number: "1043", label: null },
      ],
    },
    "POST /api/pos/pass/f1/started": {},
  });
  const screen = await draw("pos-pass");
  const text = screen.text();
  expect(text).toContain("2 chits");
  expect(text).toContain("Table 4 · round 2");
  expect(text).toContain("12 min");
  expect(text).toContain("Dana · Bar");
  expect(text).toContain("2 × Burger");
  expect(text).toContain("No onion");
  // A cancelled round says so, and offers nothing to cook.
  expect(text).toContain("Cancel 1 × Soup");
  expect(text).toContain("Cancelled — take this off.");
  // Ready waits until it is on.
  expect(button("Ready", screen.node)?.disabled).toBe(true);
  await press("On", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/pos/pass/f1/started",
    }),
  );
  screen.stop();
});

test("an empty pass says how a chit gets there", async () => {
  server = serve({ "/api/pos/pass": { chits: [], tickets: [] } });
  const screen = await draw("pos-pass");
  expect(screen.text()).toContain("Nothing waiting");
  expect(screen.text()).toContain("presses Send at the till");
  screen.stop();
});

test("a code is saved for one person, and blank boxes clear both", async () => {
  server = serve({
    "/api/pos/staff": {
      members: [
        { userId: "u1", name: "Dana Reyes" },
        { userId: "u2", name: null },
      ],
    },
    "/api/pos/staff-codes": {
      staffCodes: [
        { userId: "u1", hasCode: true, hasBadge: false, active: true },
      ],
    },
    "PUT /api/pos/staff-codes/u1": {},
    "PUT /api/pos/staff-codes/u2": {},
  });
  const screen = await draw("pos-staff-codes");
  expect(screen.text()).toContain("Dana Reyes");
  expect(screen.text()).toContain("Somebody");
  const code = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Code for Dana Reyes"]',
  );
  if (!code) throw new Error("no code box");
  expect(code.placeholder).toBe("Set");
  type(code, "4821");
  await press("Save", screen.node);
  const saved = server.calls.find((c) => c.path === "/api/pos/staff-codes/u1");
  expect(JSON.parse(saved?.body ?? "{}")).toEqual({ code: "4821" });

  await press("Clear both", screen.node);
  const cleared = server.calls.find(
    (c) => c.path === "/api/pos/staff-codes/u2",
  );
  expect(JSON.parse(cleared?.body ?? "{}")).toEqual({
    code: null,
    badge: null,
  });
  screen.stop();
});

test("a live till offers a rehearsal, and says what the last one left", async () => {
  server = serve({
    "/api/pos/sandbox": {
      sandbox: false,
      held: { bills: 3, openBills: 1, takenCents: 4_250, openDrawers: 0 },
    },
    "POST /api/pos/sandbox": { note: "Rehearsing from the next sale." },
    "DELETE /api/pos/sandbox": { bills: 3, orders: 1, drawers: 1 },
  });
  const screen = await draw("pos-sandbox");
  const text = screen.text();
  expect(text).toContain("The till is live");
  expect(text).toContain("$42.50");
  await press("Start rehearsing", screen.node);
  await confirm("Start rehearsing");
  const flip = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/sandbox",
  );
  expect(JSON.parse(flip?.body ?? "{}")).toEqual({ on: true });
  expect(screen.text()).toContain("Rehearsing from the next sale.");

  await press("Throw the practice away", screen.node);
  await confirm("Throw it away");
  expect(screen.text()).toContain(
    "3 rehearsal bills and 1 test order thrown away.",
  );
  screen.stop();
});

test("a rehearsing till warns about the card reader and will not wipe", async () => {
  server = serve({
    "/api/pos/sandbox": {
      sandbox: true,
      held: { bills: 0, openBills: 0, takenCents: 0, openDrawers: 0 },
    },
  });
  const screen = await draw("pos-sandbox");
  const text = screen.text();
  expect(text).toContain("The till is rehearsing");
  expect(text).toContain("A card reader still charges");
  expect(text).toContain("Nothing has been rung up as a rehearsal.");
  expect(button("Throw the practice away", screen.node)?.disabled).toBe(true);
  screen.stop();
});

test("tip shares must come to 100%, and a house share is warned about", async () => {
  server = serve({
    "/api/pos/settings": tillSettings,
    "PATCH /api/pos/settings": {},
  });
  const screen = await draw("pos-gratuity");
  expect(screen.text()).toContain("Asking for tips ✓");
  expect(field("Suggested percentages").value).toBe("18, 20, 25");
  expect(screen.text()).toContain("Adds up to 100%.");

  type(field("The business (%)"), "10");
  expect(screen.text()).toContain(
    "Adds up to 110% — it has to be exactly 100%.",
  );
  expect(screen.text()).toContain("given the business a share of the tips");
  expect(button("Save shares", screen.node)?.disabled).toBe(true);

  type(field("Whoever served (%)"), "70");
  await press("Save shares", screen.node);
  const shares = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(shares?.body ?? "{}")).toEqual({
    tipShares: [
      { to: "server", bp: 7000 },
      { to: "kitchen", bp: 2000 },
      { to: "house", bp: 1000 },
    ],
  });
  screen.stop();
});

test("suggestions and the service charge are sent in basis points", async () => {
  server = serve({
    "/api/pos/settings": tillSettings,
    "PATCH /api/pos/settings": {},
  });
  const screen = await draw("pos-gratuity");
  // A piece that cannot be read was dropped and the rest saved; it shuts
  // the button now, and says why.
  type(field("Suggested percentages"), "15, 20, x");
  expect(button("Save suggestions", screen.node)?.disabled).toBe(true);
  expect(screen.text()).toContain("A percentage is figures only");
  // A minus was read, then filtered out: "-5, 10" saved [1000] and said
  // nothing. Nought the same.
  type(field("Suggested percentages"), "-5, 10");
  expect(button("Save suggestions", screen.node)?.disabled).toBe(true);
  expect(screen.text()).toContain(
    "A percentage cannot be less than nought here.",
  );
  type(field("Suggested percentages"), "0, 10");
  expect(button("Save suggestions", screen.node)?.disabled).toBe(true);
  expect(screen.text()).toContain("more than nought");
  type(field("Suggested percentages"), "15, 20");
  await press("Save suggestions", screen.node);
  // A charge under nought or over a hundred: refused here, not by the server.
  type(field("Charge (%)"), "-5");
  expect(button("Save charge", screen.node)?.disabled).toBe(true);
  type(field("Charge (%)"), "150");
  expect(button("Save charge", screen.node)?.disabled).toBe(true);
  expect(screen.text()).toContain("A percentage is at most 100 here.");
  type(field("Charge (%)"), "12.5");
  type(field("Parties of at least"), "");
  await press("Save charge", screen.node);
  await press("Not charging", screen.node);
  const patches = server.calls
    .filter((c) => c.method === "PATCH")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(patches).toEqual([
    { tipPresetsBp: [1500, 2000] },
    { serviceChargeBp: 1250, serviceChargeMinGuests: null },
    { serviceChargeEnabled: true },
  ]);
  screen.stop();
});

const shifts = {
  "/api/pos/settings": tillSettings,
  "/api/pos/drawers": {
    drawers: [{ id: "d1", terminalId: "Front", openedAt: minutesAgo(90) }],
  },
  "/api/pos/drawers/d1/cash-up": {
    cashUp: {
      openingFloatCents: 10_000,
      cashSalesCents: 52_000,
      cashRefundsCents: 1_000,
      payoutsCents: 0,
      dropsCents: 20_000,
      cardSalesCents: 88_000,
      expectedCents: 41_000,
      staff: [],
      corrections: [],
    },
  },
  "/api/pos/closures": {
    closures: [
      {
        zNumber: 17,
        terminalId: null,
        closedAt: "2026-12-04T23:00:00.000Z",
        expectedCents: 30_000,
        countedCents: 29_500,
        varianceCents: -500,
        userName: "Dana",
        closedByName: "Sam",
      },
      {
        zNumber: 16,
        terminalId: "Front",
        closedAt: "2026-12-03T23:00:00.000Z",
        expectedCents: 30_000,
        countedCents: 30_000,
        varianceCents: 0,
        userName: "Sam",
        closedByName: "Sam",
      },
    ],
    before: null,
  },
  "/api/pos/tips": {
    owed: [{ userId: "u1", name: "Dana", amountCents: 3_600, count: 4 }],
    pools: [{ pool: "kitchen", amountCents: 900, count: 4 }],
  },
  "/api/pos/shifts": {
    days: 7,
    people: [
      {
        userId: "u1",
        name: "Dana",
        minutes: 330,
        shifts: 2,
        shiftId: "s1",
        onNow: true,
        since: minutesAgo(120),
        terminalId: "Front",
      },
      {
        userId: "u2",
        name: "Sam",
        minutes: 60,
        shifts: 1,
        shiftId: null,
        onNow: false,
        since: null,
        terminalId: null,
      },
    ],
  },
  "/api/pos/shifts/s1/report": {
    shift: {
      name: "Dana",
      startedAt: minutesAgo(120),
      onNow: true,
      closedOffBy: "Sam",
      closedOffNote: "left it running",
    },
    figures: {
      bills: 12,
      salesCents: 64_000,
      tableBills: 5,
      covers: 14,
      perCoverCents: 3_500,
      voids: 1,
      voidedCents: 800,
      discounts: 2,
      discountedCents: 1_200,
      comps: 0,
      compedCents: 0,
      tipsEarnedCents: 5_000,
      tipsOwedCents: 3_600,
    },
  },
  "/api/pos/receipts": {
    receipts: [
      {
        number: "R-0099",
        kind: "refund",
        ticketId: "t9",
        issuedAt: "2026-12-04T12:00:00.000Z",
        totalCents: -1_250,
      },
    ],
    before: null,
  },
  "POST /api/pos/tips/payout": { paidCents: 3_600, count: 4 },
  "POST /api/pos/shifts/clock-out": {},
  "PATCH /api/pos/settings": {},
  "POST /api/pos/tickets/t9/receipt": {
    receipt: { number: "R-0099", kind: "refund", copyNumber: 2, reprint: true },
    document: { url: "https://example.test/r/abc", warnings: [] },
    text: "",
    qrSvg: null,
    printedOn: null,
    printError: null,
    printQueued: false,
    sentTo: "dana@example.test",
  },
};

test("the shift list says who is on, what each drawer counted and what is owed", async () => {
  server = serve(shifts);
  const screen = await draw("pos-shifts");
  const text = screen.text();
  expect(text).toContain("Front · opened");
  expect(text).toContain("5h 30m over 2 shifts");
  expect(text).toContain("on since");
  expect(text).toContain("Z17");
  expect(text).toContain("short $5.00");
  expect(text).toContain("Sam (Dana's shift)");
  expect(text).toContain("counts out");
  expect(text).toContain("$36.00");
  expect(text).toContain("4 sales");
  expect(text).toContain("R-0099");
  expect(text).toContain("refund");

  // An X reading of the open drawer, without closing it.
  await press(screen.node.querySelector("button")?.textContent?.trim() ?? "");
  expect(screen.text()).toContain("Expected in the drawer");
  expect(screen.text()).toContain("$410.00");

  // The night one person served.
  await press("Tonight", screen.node);
  expect(screen.text()).toContain(
    "Clocked out by Sam, not by them — left it running",
  );
  expect(screen.text()).toContain("$35.00 a head over 5 tables");
  screen.stop();
});

test("tips are paid out to the person, and the limits are saved as percents", async () => {
  server = serve(shifts);
  const screen = await draw("pos-shifts");
  await press("Paid", screen.node);
  await confirm("Paid");
  const payout = server.calls.find((c) => c.path === "/api/pos/tips/payout");
  expect(JSON.parse(payout?.body ?? "{}")).toEqual({ userId: "u1" });

  type(field("A counter shift"), "15");
  await press("Save", screen.node);
  const saved = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(saved?.body ?? "{}")).toEqual({ staffDiscountMaxPct: 15 });

  await press("Clock out", screen.node);
  await confirm("Clock out");
  const out = server.calls.find((c) => c.path === "/api/pos/shifts/clock-out");
  expect(JSON.parse(out?.body ?? "{}").userId).toBe("u1");
  screen.stop();
});

test("a receipt can be sent again and says where it went", async () => {
  server = serve(shifts);
  const screen = await draw("pos-shifts");
  await press("Email", screen.node);
  const to = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Email the receipt to"]',
  );
  if (!to) throw new Error("no address box");
  type(to, "dana@example.test");
  await press("Send it", screen.node);
  const sent = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t9/receipt",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({
    kind: "refund",
    channel: "email",
    email: "dana@example.test",
  });
  expect(screen.text()).toContain("R-0099 — reprint, copy 2");
  expect(screen.text()).toContain("Emailed to dana@example.test.");
  screen.stop();
});

test("an empty shift list says nothing is counted rather than drawing blanks", async () => {
  server = serve({
    "/api/pos/settings": tillSettings,
    "/api/pos/drawers": { drawers: [] },
    "/api/pos/closures": { closures: [], before: null },
    "/api/pos/tips": { owed: [], pools: [] },
    "/api/pos/shifts": { days: 7, people: [] },
    "/api/pos/receipts": new Refusal(500, "The receipts could not be read."),
  });
  const screen = await draw("pos-shifts");
  const text = screen.text();
  expect(text).toContain("No drawer is open.");
  expect(text).toContain("Nobody has clocked in this week.");
  expect(text).toContain("Nothing is owed.");
  expect(text).toContain("Nothing counted yet");
  expect(text).toContain("The receipts could not be read.");
  screen.stop();
});

const products = {
  products: [
    {
      id: "p1",
      name: "Latte",
      variants: [
        { id: "v1", name: "Small", priceCents: 350 },
        { id: "v2", name: "Large", priceCents: 450 },
      ],
    },
    { id: "p2", name: "Burger", variants: [{ id: "v3", priceCents: 1_400 }] },
  ],
};
const ways = {
  orderTypes: [
    {
      id: "w1",
      code: "here",
      name: "Eat in",
      position: 0,
      active: true,
      isDefault: true,
    },
    {
      id: "w2",
      code: "away",
      name: "Take away",
      position: 1,
      active: true,
      isDefault: false,
    },
  ],
};
const choices = {
  "/api/pos/modifier-groups": {
    groups: [
      {
        id: "g1",
        name: "Milk",
        prompt: "Which milk?",
        minChoices: 1,
        maxChoices: 1,
        modifiers: [
          { id: "m1", name: "Oat", priceCents: 50 },
          { id: "m2", name: "Whole", priceCents: 0 },
        ],
      },
      {
        id: "g2",
        name: "Sauce",
        prompt: null,
        minChoices: 1,
        maxChoices: null,
        modifiers: [],
      },
    ],
  },
  "/api/shop/products": products,
  "/api/pos/order-types": ways,
  "/api/pos/way-prices": {
    prices: [{ variantId: "v3", orderTypeId: "w2", priceCents: 1_200 }],
  },
  "/api/pos/settings": tillSettings,
  "POST /api/pos/modifier-groups": {},
  "POST /api/pos/modifier-groups/g2/modifiers": {},
  "PUT /api/pos/way-prices": {},
  "POST /api/pos/products/p2/modifier-groups": {},
  "PATCH /api/pos/settings": {},
  "DELETE /api/pos/modifiers/m1": {},
};

test("each question says how many answers it takes, and an empty one warns", async () => {
  server = serve(choices);
  const screen = await draw("pos-choices");
  const text = screen.text();
  expect(text).toContain("Milk · choose 1–1");
  expect(text).toContain("Sauce · choose 1+");
  expect(text).toContain("Oat");
  expect(text).toContain(
    "No choices yet — until you add some this blocks every sale",
  );
  // A way price names the product and the way, at its own price.
  expect(text).toContain("Burger · Take away · $12.00");
  expect(text).toContain("No onion ×");

  await pressNamed("Remove Oat");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/pos/modifiers/m1",
    }),
  );
  screen.stop();
});

test("a new question and a new choice send what was typed, in cents", async () => {
  server = serve(choices);
  const screen = await draw("pos-choices");
  const question = section("Add a question");
  type(field("Name", question), "Size");
  type(field("At most", question), "");
  await press("Add question", question);
  const group = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/modifier-groups",
  );
  expect(JSON.parse(group?.body ?? "{}")).toEqual({
    name: "Size",
    minChoices: 1,
    position: 0,
  });

  const choice = section("Add a choice");
  choose(field<HTMLSelectElement>("Question", choice), "g2");
  type(field("Name", choice), "Chilli");
  type(field("Extra cost", choice), "0.75");
  type(field("Strength %", choice), "200");
  await press("Add choice", choice);
  const made = server.calls.find(
    (c) => c.path === "/api/pos/modifier-groups/g2/modifiers",
  );
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    name: "Chilli",
    priceCents: 75,
    multiplierPct: 200,
    preselected: false,
    position: 0,
  });
  screen.stop();
});

test("a way price asks which size, and is sent in cents for that size", async () => {
  server = serve(choices);
  const screen = await draw("pos-choices");
  const price = section("A price for one way of selling");
  choose(field<HTMLSelectElement>("Product", price), "p1");
  choose(field<HTMLSelectElement>("Which one", price), "v2");
  expect(price.textContent).toContain("Usually $4.50.");
  choose(field<HTMLSelectElement>("Way of selling", price), "w2");
  type(field("Price", price), "4.20");
  await press("Set the price", price);
  const put = server.calls.find((c) => c.method === "PUT");
  expect(JSON.parse(put?.body ?? "{}")).toEqual({
    variantId: "v2",
    orderTypeId: "w2",
    priceCents: 420,
  });

  const ask = section("Ask it about a product");
  choose(field<HTMLSelectElement>("Product", ask), "p2");
  choose(field<HTMLSelectElement>("Question", ask), "g1");
  const attach = [...ask.querySelectorAll("button")].find((b) => !b.disabled);
  await press(attach?.textContent?.trim() ?? "", ask);
  const attached = server.calls.find(
    (c) => c.path === "/api/pos/products/p2/modifier-groups",
  );
  expect(JSON.parse(attached?.body ?? "{}")).toEqual({
    groupId: "g1",
    position: 0,
  });

  const notes = section("Notes a counter can tap");
  type(field("Add one", notes), "allergy — nuts");
  await press("Add", notes);
  const presets = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(presets?.body ?? "{}")).toEqual({
    notePresets: ["No onion", "allergy — nuts"],
  });
  screen.stop();
});

const printer = (over: Record<string, unknown>) => ({
  id: "r1",
  label: "Front counter",
  host: "192.168.1.50",
  port: 9100,
  role: "receipt",
  transport: "socket",
  drawerPin: 2,
  enabled: true,
  lastOkAt: null,
  lastError: null,
  lastErrorAt: null,
  lastSeenAt: null,
  statusText: null,
  lastMediaType: null,
  pollUrl: null,
  waiting: 0,
  ...over,
});

const serving = {
  "/api/pos/order-types": ways,
  "/api/pos/settings": tillSettings,
  "/api/pos/readers": {
    connected: true,
    readers: [
      { id: "rd1", label: "Counter reader", status: "online" },
      { id: "rd2", label: "Patio reader", status: "offline" },
    ],
  },
  "/api/pos/terminals": {
    terminals: [
      {
        terminalId: "Front",
        label: null,
        cardReaderId: null,
        receiptPrinterId: null,
        hasDisplay: false,
      },
      {
        terminalId: "Bar",
        label: "Bar till",
        cardReaderId: "rd1",
        receiptPrinterId: "r1",
        hasDisplay: true,
      },
    ],
  },
  "/api/pos/printers": {
    printers: [
      printer({ lastError: "The printer did not answer." }),
      printer({
        id: "r2",
        label: "Bar",
        transport: "cloudprnt",
        drawerPin: null,
        waiting: 2,
        statusText: "Paper is out",
        pollUrl: "https://till.example.test/poll/abc",
        lastMediaType: "text/plain",
      }),
      printer({
        id: "r3",
        label: "Kitchen",
        role: "kitchen",
        drawerPin: null,
        enabled: false,
        lastOkAt: "2026-12-04T12:00:00.000Z",
      }),
    ],
  },
  "POST /api/pos/order-types": {},
  "PATCH /api/pos/order-types/w2": {},
  "PATCH /api/pos/settings": {},
  "PUT /api/pos/terminals/Front": {},
  "POST /api/pos/printers": {},
  "POST /api/pos/printers/r1/test": {},
  "PATCH /api/pos/printers/r1": {},
  "PUT /api/pos/terminals/Front/display": {
    url: "https://till.example.test/screen/xyz",
  },
};

test("the serving settings say how each printer and reader stands", async () => {
  server = serve(serving);
  const screen = await draw("pos-serving");
  const text = screen.text();
  expect(text).toContain("Eat in · the usual one");
  expect(text).toContain("192.168.1.50:9100 · receipts · drawer on pin 2");
  expect(text).toContain("The printer did not answer.");
  expect(text).toContain("polls us · receipts · 2 waiting");
  expect(text).toContain("Paper is out.");
  expect(text).toContain("https://till.example.test/poll/abc");
  expect(text).toContain(
    "It takes plain text only, so it cannot open a cash drawer.",
  );
  expect(text).toContain("chits · switched off");
  expect(text).toContain("Patio reader (offline)");
  expect(text).toContain("Bar till · a screen is paired");

  await pressNamed("Change Take away");
  await press("Switch it off", screen.node);
  const off = server.calls.find((c) => c.path === "/api/pos/order-types/w2");
  expect(JSON.parse(off?.body ?? "{}")).toEqual({ active: false });

  const ways_ = section("Ways you sell");
  type(field("Add another", ways_), "Kerbside pickup");
  await press("Add", ways_);
  const added = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/order-types",
  );
  expect(JSON.parse(added?.body ?? "{}")).toEqual({ name: "Kerbside pickup" });

  choose(field<HTMLSelectElement>("Front", section("Card readers")), "rd1");
  await pressNamed("Test Front counter");
  const paired = server.calls.find(
    (c) => c.path === "/api/pos/terminals/Front",
  );
  expect(JSON.parse(paired?.body ?? "{}")).toEqual({ cardReaderId: "rd1" });
  expect(server.calls).toContainEqual(
    expect.objectContaining({ path: "/api/pos/printers/r1/test" }),
  );
  screen.stop();
});

test("a printer is added by how it is reached, and a screen is paired", async () => {
  server = serve(serving);
  const screen = await draw("pos-serving");
  const printers = section("Printers");
  type(field("Name", printers), "Back bar");
  choose(field<HTMLSelectElement>("How it is reached", printers), "socket");
  type(field("Address", printers), "10.0.0.9");
  choose(field<HTMLSelectElement>("Prints", printers), "kitchen");
  await press("Add printer", printers);
  const made = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/printers",
  );
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    label: "Back bar",
    host: "10.0.0.9",
    port: 9100,
    role: "kitchen",
    transport: "socket",
    drawerPin: 0,
  });

  await press("Pair a screen", screen.node);
  const address = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Customer screen address"]',
  );
  expect(address?.value).toBe("https://till.example.test/screen/xyz");

  // The two-flow question, and the split rules.
  const before = screen.node.querySelectorAll<HTMLInputElement>(
    'input[type="radio"]',
  )[1];
  await act(async () => before?.click());
  await act(async () => {
    await new Promise((done) => setTimeout(done, 40));
  });
  const prompt = server.calls.find(
    (c) => c.method === "PATCH" && c.body?.includes("servingPrompt"),
  );
  expect(JSON.parse(prompt?.body ?? "{}")).toEqual({ servingPrompt: "first" });
  screen.stop();
});

test("no card processor says where to connect one", async () => {
  server = serve({
    ...serving,
    "/api/pos/readers": { connected: false, readers: [] },
    "/api/pos/printers": { printers: [] },
  });
  const screen = await draw("pos-serving");
  expect(screen.text()).toContain("No card processor is connected");
  expect(screen.text()).toContain("Nothing is set up to print on yet");
  screen.stop();
});

const table = (over: Record<string, unknown>) => ({
  id: "tb1",
  name: "4",
  seats: 4,
  x: 1_000,
  y: 1_000,
  width: 1_200,
  height: 1_200,
  rotation: 0,
  shape: "rect",
  active: true,
  sale: null,
  ...over,
});

const room = {
  floors: [
    {
      id: "fl1",
      name: "Dining room",
      position: 0,
      backgroundPath: null,
      backgroundWidth: null,
      backgroundHeight: null,
      active: true,
      tables: [
        table({}),
        table({
          id: "tb2",
          name: "7",
          shape: "circle",
          sale: {
            ticketId: "t7",
            number: "1050",
            label: "Okafor",
            guests: 3,
            openedAt: minutesAgo(75),
            serverId: "u2",
            serverName: "Sam",
            yours: false,
          },
        }),
        table({ id: "tb3", name: "9", active: false, seats: null }),
      ],
    },
    {
      id: "fl2",
      name: "Garden",
      position: 1,
      backgroundPath: null,
      backgroundWidth: null,
      backgroundHeight: null,
      active: true,
      tables: [],
    },
  ],
};

const floorRoutes = {
  "/api/pos/floors": room,
  "/api/pos/staff": {
    members: [
      { userId: "u1", name: "Dana" },
      { userId: "u2", name: "Sam" },
    ],
  },
  "/api/pos/sections": {
    sections: [
      { tableId: "tb1", userId: "u2", name: "Sam" },
      { tableId: "tb2", userId: "u2", name: "Sam" },
    ],
  },
  "/api/pos/order-types": {
    orderTypes: [
      { id: "w1", active: true, showsTableSelection: false },
      { id: "w3", active: true, showsTableSelection: true },
    ],
  },
  "PUT /api/pos/sections/u1": {},
  "PUT /api/pos/sections/u2": {},
  "POST /api/pos/tickets": { ticket: { id: "t-new" } },
  "POST /api/pos/tickets/t7/server": {},
};

test("the room says which tables are taken, by whom and for how long", async () => {
  server = serve(floorRoutes);
  const screen = await draw("pos-room");
  expect(screen.text()).toContain("1 of 3 in use");
  expect(
    screen.node.querySelector('[aria-label="7, Okafor, sitting 1h 15m"]'),
  ).not.toBeNull();
  expect(screen.node.querySelector('[aria-label="4, free"]')).not.toBeNull();

  await pressNamed("7, Okafor, sitting 1h 15m");
  expect(screen.text()).toContain("Okafor · sitting 1h 15m · 3 people · Sam");
  await press("Take this table", screen.node);
  await confirm("Take it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/pos/tickets/t7/server",
    }),
  );
  screen.stop();
});

test("a free table starts a seated sale, and moving it moves the section", async () => {
  server = serve(floorRoutes);
  const screen = await draw("pos-room");
  await pressNamed("4, free");
  expect(screen.text()).toContain("Nobody is sitting here. Seats 4.");

  // Given to Dana: she gains it, and Sam keeps only the other one.
  choose(field<HTMLSelectElement>("Looked after by"), "u1");
  await new Promise((done) => setTimeout(done, 0));
  await press("Start a sale here", screen.node);
  const given = server.calls.filter((c) => c.method === "PUT");
  expect(given.map((c) => [c.path, JSON.parse(c.body ?? "{}")])).toEqual([
    ["/api/pos/sections/u1", { tableIds: ["tb1"] }],
    ["/api/pos/sections/u2", { tableIds: ["tb2"] }],
  ]);
  const sale = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/tickets",
  );
  expect(JSON.parse(sale?.body ?? "{}")).toEqual({
    terminalId: "T1",
    orderType: "w3",
    tableIds: ["tb1"],
  });

  await pressNamed("9, free");
  expect(screen.text()).toContain("This table is out of service.");
  expect(button("Start a sale here", screen.node)?.disabled).toBe(true);

  await press("Garden", screen.node);
  expect(screen.text()).toContain("No tables here yet.");
  screen.stop();
});

test("the room editor moves a table by keys, and saves only what moved", async () => {
  server = serve({
    "/api/pos/floors": room,
    "PUT /api/pos/tables/positions": {},
    "PATCH /api/pos/tables/tb1": {},
    "POST /api/pos/tables": {},
    "POST /api/pos/floors": {},
  });
  const screen = await draw("pos-room-editor");
  expect(screen.text()).toContain("Tap a table to change it");
  const four = screen.node.querySelector<HTMLElement>('[aria-label="4, free"]');
  await act(async () => {
    four?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  expect(screen.text()).toContain("Moved but not saved yet.");
  await press("Save the room", screen.node);
  const saved = server.calls.find((c) => c.method === "PUT");
  const moved = JSON.parse(saved?.body ?? "{}").tables.find(
    (t: { id: string }) => t.id === "tb1",
  );
  expect(moved).toMatchObject({ x: 1_100, y: 1_000 });

  await pressNamed("4, free");
  await press("Make it round", screen.node);
  await press("Take it out of service", screen.node);
  const off = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(off?.body ?? "{}")).toEqual({ active: false });

  type(field("A table"), "12");
  await pressNamed("Add a table");
  const added = server.calls.find((c) => c.path === "/api/pos/tables");
  expect(JSON.parse(added?.body ?? "{}")).toEqual({
    name: "12",
    floorId: "fl1",
  });
  type(field("A floor"), "Terrace");
  await pressNamed("Add a floor");
  const floor = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/pos/floors",
  );
  expect(JSON.parse(floor?.body ?? "{}")).toEqual({ name: "Terrace" });
  screen.stop();
});

test("a room with no floors says so", async () => {
  server = serve({ "/api/pos/floors": { floors: [] } });
  const screen = await draw("pos-room-editor");
  expect(screen.text()).toContain("No floors yet.");
  screen.stop();
});

const sellSettings = {
  ...tillSettings,
  settings: { ...tillSettings.settings, tipsEnabled: false },
};

function till(over: Record<string, unknown> = {}) {
  return {
    "/api/shop/products": products,
    "/api/pos/modifier-groups": { groups: [] },
    "/api/pos/tickets": { tickets: [{ id: "t1", number: "1042", lines: 2 }] },
    "/api/pos/drawers/current": {
      drawer: { id: "d1", openingFloatCents: 10_000 },
      expectedCents: 10_000,
      blind: false,
      events: [],
    },
    "/api/pos/drawers": { drawers: [] },
    "/api/pos/shifts/current": { shift: null, minutes: 0 },
    "/api/pos/settings": sellSettings,
    "/api/pos/order-types": {
      orderTypes: [ways.orderTypes[0]],
    },
    "/api/pos/sign-in": { servingAs: { userId: "u1", name: "Dana" } },
    "/api/pos/tickets/t1": {
      ticket: { id: "t1", number: "1042", status: "open" },
      customer: null,
      lines: [
        {
          id: "l1",
          name: "Latte",
          quantity: 2,
          unitPriceCents: 450,
          modifiers: [{ name: "Oat", priceCents: 50 }],
          note: "extra hot",
          firedQuantity: 0,
        },
        {
          id: "l2",
          name: "Burger",
          quantity: 1,
          unitPriceCents: 1_400,
          firedQuantity: 1,
        },
      ],
      totals: { totalCents: 2_400 },
      tipSuggestions: [],
      guests: 2,
    },
    "/api/pos/tickets/t1/parts": { parts: [] },
    "/api/pos/tickets/t1/collect": { collection: null, reader: false },
    "POST /api/pos/tickets/t1/lines": {},
    "POST /api/pos/tickets/t1/tender": {
      order: { number: "SO-9" },
      changeCents: 600,
      roundingCents: 0,
      cashCents: 2_400,
      cardCents: 0,
    },
    "POST /api/pos/tickets/t1/split": {},
    "POST /api/pos/tickets/t1/void": {},
    "POST /api/pos/tickets/t1/discount": {},
    "POST /api/pos/drawers/movement": {},
    "POST /api/pos/drawers/d1/close": {
      zNumber: 18,
      expectedCents: 10_000,
      countedCents: 9_800,
      varianceCents: -200,
      blind: false,
    },
    "POST /api/pos/shifts/clock-in": {},
    ...over,
  };
}

test("an open bill is picked up, rung on, and shows each line in money", async () => {
  server = serve(till());
  const screen = await draw("pos");
  expect(screen.text()).toContain("Drawer open · $100.00 cash");
  expect(screen.text()).toContain("Nothing rung up.");

  await press("1042", screen.node);
  await press("Burger$14.00", screen.node);
  const line = server.calls.find((c) => c.path === "/api/pos/tickets/t1/lines");
  expect(JSON.parse(line?.body ?? "{}")).toMatchObject({
    productId: "p2",
    variantId: "v3",
    quantity: 1,
    modifiers: [],
  });
  const text = screen.text();
  expect(text).toContain("2 × Latte$9.00");
  expect(text).toContain("Oat $0.50");
  expect(text).toContain("extra hot");
  expect(text).toContain("Total$24.00");
  expect(text).toContain("3 items · show the sale$24.00");
  screen.stop();
});

test("cash given is sent in cents, and the change is said", async () => {
  server = serve(till());
  const screen = await draw("pos");
  await press("1042", screen.node);
  type(field("Cash given"), "30");
  // The first of the two: the sale card, not the bar along the bottom.
  await press("Cash $24.00");
  const paid = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t1/tender",
  );
  expect(JSON.parse(paid?.body ?? "{}")).toMatchObject({
    method: "cash",
    tenderedCents: 3_000,
  });
  expect(screen.text()).toContain("$6.00");
  screen.stop();
});

test("a bill splits evenly, or by shares with names", async () => {
  server = serve(till());
  const screen = await draw("pos");
  await press("1042", screen.node);
  await press("Split 3", screen.node);
  type(field("Shares each"), "2,1,1");
  type(field("Names"), "Dave, Sue, Raj");
  await press("Split it that way", screen.node);
  const splits = server.calls
    .filter((c) => c.path === "/api/pos/tickets/t1/split")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(splits[0]).toEqual({ ways: 3 });
  expect(splits[1]).toEqual({
    weights: [2, 1, 1],
    labels: ["Dave", "Sue", "Raj"],
  });
  screen.stop();
});

test("a line is voided with a reason, and the whole sale discounted by percent", async () => {
  server = serve(till());
  const screen = await draw("pos");
  await press("1042", screen.node);
  await press("2 × Latte$9.00", screen.node);
  const dialog = () => document.querySelector("dialog[open]") ?? document.body;
  expect(dialog().textContent).toContain("Cancels it before anybody pays.");
  expect(button("Confirm", dialog())?.disabled).toBe(true);
  type(field("Why", dialog()), "Rang it up twice");
  await press("Confirm", dialog());
  const voided = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t1/void",
  );
  expect(JSON.parse(voided?.body ?? "{}")).toEqual({
    lineId: "l1",
    reason: "Rang it up twice",
  });

  await press("Void, discount or comp the whole sale", screen.node);
  await press("Off", dialog());
  expect(dialog().textContent).toContain(
    "You may go past the counter's limit.",
  );
  // Blank, nought, a minus and more than all of it: the server takes 1 to
  // 100 and said so only after the press.
  type(field("Why", dialog()), "Regular");
  expect(button("Confirm", dialog())?.disabled).toBe(true);
  for (const typed of ["0", "-5", "150"]) {
    type(field("Percent off", dialog()), typed);
    expect(button("Confirm", dialog())?.disabled).toBe(true);
  }
  expect(dialog().textContent).toContain("A percentage is at most 100 here.");
  type(field("Percent off", dialog()), "10");
  await press("Confirm", dialog());
  const off = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t1/discount",
  );
  expect(JSON.parse(off?.body ?? "{}")).toEqual({
    percent: 10,
    reason: "Regular",
  });
  screen.stop();
});

test("the drawer takes a payout with its reason and closes on a count", async () => {
  server = serve(till());
  const screen = await draw("pos");
  expect(screen.text()).toContain("Should be in the drawer$100.00");
  type(field("Amount out"), "12.50");
  type(field("What for"), "Milk");
  await press("Payout", screen.node);
  const out = server.calls.find((c) => c.path === "/api/pos/drawers/movement");
  expect(JSON.parse(out?.body ?? "{}")).toEqual({
    kind: "payout",
    amountCents: 1_250,
    note: "Milk",
  });

  await press("Clock in", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({ path: "/api/pos/shifts/clock-in" }),
  );

  type(field("Counted"), "98");
  const close = [...screen.node.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Count and close"),
  );
  await act(async () => close?.click());
  const dialogOpen = document.querySelector("dialog[open]");
  if (dialogOpen) {
    const yes = [...dialogOpen.querySelectorAll("button")].at(-1);
    await act(async () => yes?.click());
  }
  await act(async () => {
    await new Promise((done) => setTimeout(done, 40));
  });
  const closed = server.calls.find(
    (c) => c.path === "/api/pos/drawers/d1/close",
  );
  expect(JSON.parse(closed?.body ?? "{}")).toEqual({ countedCents: 9_800 });
  screen.stop();
});

test("a card sale sends what the slip says, with the tip a suggestion filled in", async () => {
  server = serve(
    till({
      "/api/pos/settings": {
        ...tillSettings,
        settings: { ...tillSettings.settings, tipsEnabled: true },
      },
      "/api/pos/tickets/t1": {
        ...(till()["/api/pos/tickets/t1"] as object),
        tipSuggestions: [{ bp: 1_800, cents: 432 }],
      },
      "POST /api/pos/tickets/t1/tender": {
        order: { number: "SO-10" },
        changeCents: 0,
        roundingCents: 0,
        cashCents: 0,
        cardCents: 2_400,
      },
    }),
  );
  const screen = await draw("pos");
  await press("1042", screen.node);
  // Cash, the slip has nothing to say: there is no card money to match.
  expect(screen.text()).not.toContain("From the slip (optional)");
  await press("Card", screen.node);
  expect(screen.text()).toContain(
    "Take it on the card machine, then press below. Nothing goes in the drawer.",
  );
  type(field("Reference"), " A1B2C3 ");
  type(field("Card"), "Visa");
  type(field("Last four"), "4242");
  // A tip under nought was read as minus five, left out of the request, and
  // the sale rung with the button open and nothing said.
  type(field("Tip"), "-5");
  expect(button("Card $24.00", screen.node)?.disabled).toBe(true);
  expect(screen.text()).toContain("An amount cannot be less than nought here.");
  expect(
    server.calls.find((c) => c.path === "/api/pos/tickets/t1/tender"),
  ).toBeUndefined();
  await press("18% · $4.32", screen.node);
  expect(field("Tip").value).toBe("4.32");
  await press("Card $24.00", screen.node);
  const paid = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t1/tender",
  );
  const body = JSON.parse(paid?.body ?? "{}");
  expect(body).toMatchObject({
    method: "card",
    card: {
      reference: "A1B2C3",
      brand: "Visa",
      lastFour: "4242",
      tipCents: 432,
    },
  });
  // A card takes the exact amount, so nothing is said to have been handed over.
  expect(body.tenderedCents).toBeUndefined();
  expect(body.cardCents).toBeUndefined();
  expect(typeof body.operationId).toBe("string");
  expect(screen.text()).toContain("SO-10 paid");
  expect(screen.text()).not.toContain("change");
  screen.stop();
});

test("part on the card is sent in cents beside the cash, and a blank slip sends none", async () => {
  server = serve(till());
  const screen = await draw("pos");
  await press("1042", screen.node);
  type(field("Cash given"), "20");
  type(field("Part on the card"), "4.50");
  // Card money is moving, so the slip is offered; left blank, it is not sent.
  expect(screen.text()).toContain("From the slip (optional)");
  await press("Cash $24.00");
  const paid = server.calls.find(
    (c) => c.path === "/api/pos/tickets/t1/tender",
  );
  const body = JSON.parse(paid?.body ?? "{}");
  expect(body).toMatchObject({
    method: "cash",
    tenderedCents: 2_000,
    cardCents: 450,
  });
  expect(body.card).toBeUndefined();
  screen.stop();
});

test("a paired reader is asked for the money, waited on, and stopped", async () => {
  let attempt: unknown = null;
  server = serve(
    till({
      "/api/pos/tickets/t1/collect": () => ({
        collection: attempt,
        reader: true,
      }),
      "POST /api/pos/tickets/t1/collect": () => {
        attempt = {
          id: "a1",
          status: "waiting",
          amountCents: 2_400,
          message: null,
        };
        return {};
      },
      "DELETE /api/pos/tickets/t1/collect": () => {
        attempt = {
          id: "a1",
          status: "failed",
          amountCents: 2_400,
          message: "Cancelled at the till.",
        };
        return {};
      },
    }),
  );
  const screen = await draw("pos");
  await press("1042", screen.node);
  // Only once card money is moving.
  expect(button("Take it on the reader")).toBeUndefined();
  await press("Card", screen.node);
  await press("Take it on the reader", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/pos/tickets/t1/collect",
    }),
  );
  expect(screen.text()).toContain(
    "Waiting for the card — $24.00 on the reader.",
  );
  await press("Stop waiting", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/pos/tickets/t1/collect",
    }),
  );
  expect(screen.text()).toContain("Cancelled at the till.");
  expect(screen.text()).not.toContain("Waiting for the card");
  screen.stop();
});

test("a reader that refuses says why rather than doing nothing", async () => {
  server = serve(
    till({
      "/api/pos/tickets/t1/collect": { collection: null, reader: true },
      "POST /api/pos/tickets/t1/collect": new Refusal(
        409,
        "The card processor is not connected.",
      ),
    }),
  );
  const screen = await draw("pos");
  await press("1042", screen.node);
  await press("Card", screen.node);
  await press("Take it on the reader", screen.node);
  expect(screen.text()).toContain("The card processor is not connected.");
  screen.stop();
});

test("with nothing answering, a sale is rung and paid on the terminal, then sent in order", async () => {
  let dark = true;
  server = serve(till({ "/api/pos/tickets": { tickets: [] } }));
  const served = globalThis.fetch;
  /*
   * While it is dark every change fails the way a dropped line fails, with
   * no answer at all; reads still come from the server so the menu is there.
   * Once it is back, every change is taken.
   */
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://localhost").pathname;
    if (method === "GET") {
      return served(input, init);
    }
    server.calls.push({
      method,
      path,
      url: path,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (dark) throw new TypeError("Failed to fetch");
    return new Response("{}", {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const screen = await draw("pos");
  await press("Burger$14.00", screen.node);
  let text = screen.text();
  expect(text).toContain("1 × Burger$14.00");
  expect(text).toContain("Offline · 2 changes waiting to send");
  expect(text).toContain(
    "Corrections need the connection back — selling and taking cash do not.",
  );
  // A correction needs somebody's permission checked, so the row is shut.
  const row = [...screen.node.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("1 × Burger"),
  );
  expect(row?.disabled).toBe(true);

  type(field("Cash given"), "20");
  await press("Cash $14.00");
  text = screen.text();
  expect(text).toContain("paid — waiting to send");
  expect(text).toContain(
    "It reaches the books when the connection comes back.",
  );
  expect(text).toContain("Offline · 3 changes waiting to send");

  // The line comes back: the queue goes out in the order it was rung.
  dark = false;
  const before = server.calls.length;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  for (let i = 0; i < 100 && screen.text().includes("waiting to send"); i++) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20));
    });
  }
  const sent = server.calls
    .slice(before)
    .filter((c) => c.method === "POST")
    .map((c) => ({ path: c.path, body: JSON.parse(c.body ?? "{}") }));
  expect(sent.map((c) => c.path.replace(/[0-9a-f-]{36}/, ":id"))).toEqual([
    "/api/pos/tickets",
    "/api/pos/tickets/:id/lines",
    "/api/pos/tickets/:id/tender",
  ]);
  const [opened, line, paid] = sent;
  // One sale: the ticket the terminal named is the one the line and the
  // money go onto.
  expect(line?.path).toBe(`/api/pos/tickets/${opened?.body.id}/lines`);
  expect(paid?.path).toBe(`/api/pos/tickets/${opened?.body.id}/tender`);
  expect(line?.body).toMatchObject({
    productId: "p2",
    variantId: "v3",
    quantity: 1,
  });
  expect(paid?.body).toMatchObject({ method: "cash", tenderedCents: 2_000 });
  expect(typeof paid?.body.operationId).toBe("string");
  expect(screen.text()).not.toContain("Offline ·");
  expect(screen.text()).not.toContain("was refused");
  screen.stop();
});

/**
 * The tile shows what the ticket will charge.
 *
 * A cap priced 10.00 with a price of 1.00 set for the shop's own currency read
 * "$10.00" on its tile and rang at 1.00: the tile printed the variant's own
 * price and the basket asked the price resolver. The till's menu now asks the
 * server for the resolver's answer and the tile prints that.
 */
test("a tile shows the price the till will ring, not the variant's own", async () => {
  server = serve(
    till({
      "/api/shop/products": {
        products: [
          {
            id: "p9",
            name: "Cap",
            variants: [{ id: "v9", priceCents: 1_000, tillPriceCents: 100 }],
          },
          // Nothing set for the till: the variant's own price, as before.
          {
            id: "p2",
            name: "Burger",
            variants: [{ id: "v3", priceCents: 1_400 }],
          },
        ],
      },
    }),
  );
  const screen = await draw("pos");
  expect(button("Cap$1.00", screen.node)).toBeDefined();
  expect(screen.text()).not.toContain("Cap$10.00");
  expect(button("Burger$14.00", screen.node)).toBeDefined();
  // And the menu was asked for with the till's prices.
  expect(
    server.calls.some(
      (c) => c.path === "/api/shop/products" && /priced=till/.test(c.url ?? ""),
    ),
  ).toBe(true);
  screen.stop();
});
