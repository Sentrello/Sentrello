import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { type } from "../lib/typing";
import { Settings, SettingsIntegrations, SettingsUpdates } from "./settings";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Settings: the business's own details, the tax regimes it works in, the
 * payment processors it is connected to, and its updates.
 *
 * Read back the way the owner reads them, and by what each control sends:
 * the business card saves only what changed, so a field somebody else just
 * saved is not written back over.
 */
const business = {
  name: "Hive & Wick",
  slug: "hive-wick",
  address: "2 High St",
  taxId: "••••6789",
  taxIdLabel: "VAT number",
  paymentInstructions: "",
  city: "York",
  postcode: "YO1 7HH",
  countryCode: "US",
  baseCurrency: "USD",
  baseCurrencyLocked: false,
  currencyChoices: ["USD", "CAD", "GBP", "EUR"],
  email: "",
  phone: "",
  iban: "",
  timezone: "",
};

const settings = (over: Record<string, unknown> = {}) => ({
  business: { ...business, ...over },
  instance: {
    baseUrl: "https://books.example.test",
    baseUrlMatchesRequest: true,
  },
  email: { configured: false, from: null },
  payments: {
    stripe: {
      configured: false,
      webhookConfigured: false,
      testMode: true,
      webhookUrl: "https://books.example.test/api/webhooks/stripe",
    },
    paypal: {
      configured: false,
      webhookConfigured: false,
      environment: "sandbox",
      webhookUrl: "https://books.example.test/api/webhooks/paypal",
    },
  },
});

type Route = unknown | ((body: unknown) => unknown);
let routes: Record<string, Route> = {};
let calls: { method: string; path: string; body?: unknown }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  routes = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const route = routes[`${method} ${path}`] ?? routes[path];
    let answer = typeof route === "function" ? route(body) : route;
    let status = 200;
    if (answer instanceof Refused) {
      status = answer.status;
      answer = { error: answer.error, ...answer.extra };
    } else if (route === undefined) {
      status = 404;
      answer = { error: "Not found" };
    }
    return new Response(JSON.stringify(answer ?? {}), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
/*
 * Whatever a test drew is taken down here, so a failed assertion cannot
 * leave a mounted root behind for every later file to trip over.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  globalThis.fetch = realFetch;
});

/** An answer that is not a 200, with anything else the route says. */
class Refused {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly extra: Record<string, unknown> = {},
  ) {}
}

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });
}

/** Until the screen has stopped changing and is past its loading line. */
async function quiet(node: HTMLElement) {
  let before = node.textContent;
  for (let i = 0; i < 150; i++) {
    await settle();
    const now = node.textContent;
    if (now === before && !now?.includes("Loading…")) return;
    before = now;
  }
}

async function draw(screen: ReactNode) {
  const node = document.createElement("div");
  document.body.append(node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(node);
  left.push(() => {
    act(() => root.unmount());
    client.clear();
    node.remove();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>{screen}</QueryClientProvider>,
    );
  });
  await quiet(node);
  return node;
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
  );
}

async function press(node: HTMLElement, label: string) {
  const found = button(node, label);
  if (!found) throw new Error(`no button ${label}`);
  await act(async () => found.click());
  await quiet(node);
}

/** The box under a field's label, by the label's words. */
function box<T extends Element = HTMLInputElement>(
  node: ParentNode,
  label: string,
): T {
  for (const holder of node.querySelectorAll("label")) {
    if (holder.querySelector("span")?.textContent?.trim() !== label) continue;
    const found = holder.querySelector("input, select, textarea");
    if (found) return found as unknown as T;
  }
  throw new Error(`no box labelled ${label}`);
}

function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const sent = (method: string, path: string) =>
  calls
    .filter((c) => c.method === method && c.path === path)
    .map((c) => c.body);

// --- the business --------------------------------------------------------------

function business_(over: Record<string, unknown> = {}) {
  routes = {
    "/api/settings": settings(over),
    "/api/tax-regimes": {
      regimes: [
        { id: "us-sales-tax", label: "US sales tax" },
        { id: "uk-vat", label: "UK VAT" },
      ],
      chosen: ["us-sales-tax"],
    },
    "/api/dashboard/onboarding": { hidden: 0 },
    "PUT /api/settings": {},
    "PUT /api/tax-regimes": {},
  };
}

test("saving the business sends only what changed", async () => {
  business_();
  const node = await draw(<Settings />);
  expect(box(node, "Name").value).toBe("Hive & Wick");
  // Nothing changed is nothing to save.
  expect(button(node, "Save")?.disabled).toBe(true);
  // The tax number is never sent back to the screen whole.
  expect(node.textContent).toContain(
    "Hidden for safety. Type a new one to replace it.",
  );
  expect(node.textContent).toContain("ZIP code");

  type(box(node, "Name"), "Hive and Wick");
  type(box<HTMLTextAreaElement>(node, "Address"), "4 Low St");
  type(box(node, "Timezone"), "America/New_York");
  expect(button(node, "Save")?.disabled).toBe(false);
  await press(node, "Save");
  expect(sent("PUT", "/api/settings")).toEqual([
    {
      name: "Hive and Wick",
      address: "4 Low St",
      timezone: "America/New_York",
    },
  ]);
});

test("a blank name cannot be saved", async () => {
  business_();
  const node = await draw(<Settings />);
  type(box(node, "Name"), "");
  expect(button(node, "Save")?.disabled).toBe(true);
});

test("choosing a country fills in its currency while the books are empty", async () => {
  business_();
  const node = await draw(<Settings />);
  choose(box<HTMLSelectElement>(node, "Country"), "GB");
  expect(box<HTMLSelectElement>(node, "Currency").value).toBe("GBP");
  // The postcode's own word follows the country.
  expect(node.textContent).toContain("Postcode");
  await press(node, "Save");
  expect(sent("PUT", "/api/settings")).toEqual([
    { countryCode: "GB", baseCurrency: "GBP" },
  ]);
});

/**
 * The regimes follow the country until somebody chooses, on the screen too.
 *
 * Saving Country = Canada switched the server to Canada's regime and left
 * "US sales tax" ticked underneath until the page was loaded again.
 */
test("saving a country redraws the tax regimes the server now answers", async () => {
  business_();
  const node = await draw(<Settings />);
  const ticked = () =>
    [...node.querySelectorAll("label")]
      .filter((l) => l.querySelector<HTMLInputElement>("input")?.checked)
      .map((l) => l.textContent?.trim());
  expect(ticked()).toContain("US sales tax");

  choose(box<HTMLSelectElement>(node, "Country"), "CA");
  // What the server says once the country is Canada.
  routes["/api/tax-regimes"] = {
    regimes: [
      { id: "us-sales-tax", label: "US sales tax" },
      { id: "ca-tax", label: "Canada (GST/HST, QST, PST)" },
    ],
    chosen: ["ca-tax"],
    madeChoice: false,
  };
  await press(node, "Save");
  expect(ticked()).toContain("Canada (GST/HST, QST, PST)");
  expect(ticked()).not.toContain("US sales tax");
});

test("once the books have entries the currency is fixed, and a country leaves it alone", async () => {
  business_({ baseCurrencyLocked: true });
  const node = await draw(<Settings />);
  const currency = box<HTMLSelectElement>(node, "Currency");
  expect(currency.disabled).toBe(true);
  expect(node.textContent).toContain(
    "Set once the books are empty. Yours already have entries in it.",
  );
  choose(box<HTMLSelectElement>(node, "Country"), "DE");
  expect(currency.value).toBe("USD");
  await press(node, "Save");
  expect(sent("PUT", "/api/settings")).toEqual([{ countryCode: "DE" }]);
});

test("a server too old to send the currencies still draws the card", async () => {
  business_({
    baseCurrency: undefined,
    baseCurrencyLocked: undefined,
    currencyChoices: undefined,
  });
  const node = await draw(<Settings />);
  expect(node.textContent).toContain("Your business");
  // Nothing to offer, and no blank option pretending to be one.
  expect(box<HTMLSelectElement>(node, "Currency").options.length).toBe(0);
});

test("a refused save says why", async () => {
  business_();
  routes["PUT /api/settings"] = new Refused(400, "That timezone is not real.");
  const node = await draw(<Settings />);
  type(box(node, "Timezone"), "Mars/Olympus");
  await press(node, "Save");
  expect(node.textContent).toContain("That timezone is not real.");
});

test("an address the server does not answer to is warned about", async () => {
  business_();
  routes["/api/settings"] = {
    ...settings(),
    instance: {
      baseUrl: "http://localhost:3000",
      baseUrlMatchesRequest: false,
    },
  };
  const node = await draw(<Settings />);
  expect(node.textContent).toContain(
    "Links in emails are built from http://localhost:3000.",
  );
  expect(node.textContent).toContain(
    "That does not match the address you are using right now.",
  );
});

test("a hidden checklist can be brought back", async () => {
  business_();
  routes["/api/dashboard/onboarding"] = { hidden: 3 };
  routes["POST /api/dashboard/onboarding/restore"] = {};
  const node = await draw(<Settings />);
  await press(node, "Show it on the dashboard again");
  expect(sent("POST", "/api/dashboard/onboarding/restore")).toHaveLength(1);
});

// --- tax regimes ---------------------------------------------------------------

function regime(node: ParentNode, label: string) {
  const found = [...node.querySelectorAll("label")].find(
    (l) => l.textContent?.trim() === label,
  );
  const input = found?.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (!input) throw new Error(`no regime ${label}`);
  return input;
}

test("a tax regime is turned on with the others it joins", async () => {
  business_();
  const node = await draw(<Settings />);
  expect(regime(node, "US sales tax").checked).toBe(true);
  await act(async () => regime(node, "UK VAT").click());
  await quiet(node);
  expect(sent("PUT", "/api/tax-regimes")).toEqual([
    { regimes: ["us-sales-tax", "uk-vat"] },
  ]);
});

test("turning off the last regime asks first, and Cancel sends nothing", async () => {
  business_();
  const node = await draw(<Settings />);
  await act(async () => regime(node, "US sales tax").click());
  await quiet(node);
  const dialog = () => document.querySelector("dialog[open]");
  expect(dialog()?.textContent).toContain("Turn off every tax regime?");
  await press(dialog() as HTMLElement, "Cancel");
  expect(sent("PUT", "/api/tax-regimes")).toEqual([]);
  expect(regime(node, "US sales tax").checked).toBe(true);

  await act(async () => regime(node, "US sales tax").click());
  await quiet(node);
  await press(dialog() as HTMLElement, "Turn them all off");
  expect(sent("PUT", "/api/tax-regimes")).toEqual([{ regimes: [] }]);
});

// --- integrations --------------------------------------------------------------

const account = (over: Record<string, unknown> = {}) => ({
  id: "pa1",
  provider: "stripe",
  mode: "test",
  publicKey: "pk_test_1",
  secretHint: "4242",
  hasWebhookSecret: false,
  enabled: false,
  lastTestOk: false,
  lastTestMessage: "The key was refused.",
  accountLabel: "Hive & Wick (test)",
  ...over,
});

function integrations(
  accounts: unknown[],
  extra: Record<string, unknown> = {},
) {
  routes = {
    "/api/settings": settings(),
    "/api/payments/accounts": {
      accounts,
      canStoreSecrets: true,
      environmentFallback: null,
      unclaimedEvents: [],
      ...extra,
    },
  };
}

test("mail not set up says what that costs, and nothing stored says so", async () => {
  integrations([]);
  const node = await draw(<SettingsIntegrations />);
  const text = node.textContent ?? "";
  expect(text).toContain("not set up");
  expect(text).toContain(
    "Invoices, receipts and password resets cannot be delivered",
  );
  expect(text).toContain("Nothing stored for this mode yet.");
  expect(text).toContain("https://books.example.test/api/webhooks/stripe");
  // No key typed and none stored: there is nothing to connect with.
  expect(button(node, "Connect Stripe")?.disabled).toBe(true);
});

test("a key is stored, then the connection is tested and each step reported", async () => {
  integrations([]);
  routes["PUT /api/payments/accounts/stripe/test"] = {};
  routes["POST /api/payments/accounts/stripe/test/connect"] = new Refused(
    502,
    "",
    {
      steps: [
        { step: "Key accepted", ok: true },
        { step: "Webhook registered", ok: false, detail: "Rate limited" },
      ],
    },
  );
  const node = await draw(<SettingsIntegrations />);
  type(box(node, "Publishable key"), "pk_test_9");
  const secrets = [...node.querySelectorAll("label")].filter(
    (l) => l.querySelector("span")?.textContent === "Secret key",
  );
  type(secrets[0]?.querySelector("input") as HTMLInputElement, "sk_test_9");
  await press(node, "Connect Stripe");
  expect(sent("PUT", "/api/payments/accounts/stripe/test")).toEqual([
    { publicKey: "pk_test_9", secretKey: "sk_test_9" },
  ]);
  expect(node.textContent).toContain("✓ Key accepted");
  expect(node.textContent).toContain("✗ Webhook registered — Rate limited");
});

test("a stored key reads back by its last four, and can be forgotten", async () => {
  integrations([account()]);
  routes["DELETE /api/payments/accounts/stripe/test"] = {};
  const node = await draw(<SettingsIntegrations />);
  const text = node.textContent ?? "";
  expect(text).toContain(
    "Key ending 4242 · Hive & Wick (test) · no webhook secret yet",
  );
  expect(text).toContain("The key was refused.");
  expect(box(node, "Publishable key").value).toBe("pk_test_1");
  await press(node, "Forget these keys");
  expect(sent("DELETE", "/api/payments/accounts/stripe/test")).toHaveLength(1);

  // Live is a different stored account, and there is none.
  await press(node, "Live — Stripe");
  expect(node.textContent).toContain("Nothing stored for this mode yet.");
});

test("the account taking payments is stopped before it can be forgotten", async () => {
  integrations([
    account({
      mode: "live",
      enabled: true,
      hasWebhookSecret: true,
      lastTestOk: true,
      lastTestMessage: "Connected.",
    }),
  ]);
  routes["POST /api/payments/accounts/disable"] = {};
  const node = await draw(<SettingsIntegrations />);
  expect(node.textContent).toContain("taking payments");
  await press(node, "Live — Stripe");
  expect(button(node, "Forget these keys")).toBeUndefined();
  expect(button(node, "Reconnect Stripe")).toBeDefined();
  await press(node, "Stop using it");
  expect(sent("POST", "/api/payments/accounts/disable")).toHaveLength(1);
});

test("a key from the server's environment is named, and so are events nothing claimed", async () => {
  integrations([], {
    canStoreSecrets: false,
    environmentFallback: {
      account: "Someone Else Ltd",
      hint: "9z9z",
      live: true,
    },
    unclaimedEvents: [
      {
        provider: "stripe",
        eventId: "evt_2",
        eventType: "charge.succeeded",
        receivedAt: "2026-12-02T10:00:00.000Z",
      },
      {
        provider: "stripe",
        eventId: "evt_1",
        eventType: "charge.refunded",
        receivedAt: "2026-12-01T10:00:00.000Z",
      },
    ],
  });
  const node = await draw(<SettingsIntegrations />);
  const text = node.textContent ?? "";
  expect(text).toContain("This instance cannot store credentials");
  expect(text).toContain("ending 9z9z, which belongs to Someone Else Ltd");
  expect(text).toContain(
    "2 payment events arrived that nothing here recognized",
  );
  expect(text).toContain("charge.succeeded");
  expect(text).toContain("evt_2 is the most recent.");
});

// --- updates -------------------------------------------------------------------

function updates(over: Record<string, unknown> = {}) {
  routes = {
    "/api/settings/updates": {
      current: "2.0.1",
      rollbackTo: null,
      canApply: true,
      managedExternally: false,
      status: { state: "idle" },
      ...over,
    },
    "/api/modules/failed": { failed: [] },
  };
}

test("nothing is asked of anybody until somebody checks", async () => {
  updates();
  routes["POST /api/settings/updates/check"] = {
    current: "2.0.1",
    latest: "2.0.1",
    updateAvailable: false,
  };
  const node = await draw(<SettingsUpdates />);
  expect(node.textContent).toContain("Running version 2.0.1.");
  expect(node.textContent).toContain("not checked");
  expect(calls.some((c) => c.path === "/api/settings/updates/check")).toBe(
    false,
  );
  await press(node, "Check for updates");
  expect(node.textContent).toContain("up to date");
  expect(node.textContent).toContain(
    "Version 2.0.1 is the newest release, and this instance is on it.",
  );
});

test("a newer release is applied only when pressed", async () => {
  updates();
  routes["POST /api/settings/updates/check"] = {
    current: "2.0.1",
    latest: "2.1.0",
    updateAvailable: true,
  };
  routes["POST /api/settings/updates"] = {};
  const node = await draw(<SettingsUpdates />);
  await press(node, "Check for updates");
  expect(node.textContent).toContain("update available");
  expect(node.textContent).toContain(
    "Nothing updates on its own — this instance stays on 2.0.1 until you press it.",
  );
  await press(node, "Update to 2.1.0");
  expect(sent("POST", "/api/settings/updates")).toHaveLength(1);
});

test("an instance that cannot update itself says what to run instead", async () => {
  updates({ canApply: false });
  routes["POST /api/settings/updates/check"] = {
    current: "2.0.1",
    latest: "2.1.0",
    updateAvailable: true,
  };
  const node = await draw(<SettingsUpdates />);
  await press(node, "Check for updates");
  expect(node.textContent).toContain("so run sentrello update on the server.");
  expect(button(node, "Update to 2.1.0")).toBeUndefined();
});

test("going back asks first, and a module that did not start is named", async () => {
  updates({
    rollbackTo: "2.0.0",
    status: { state: "failed", message: "The new image would not start." },
  });
  routes["/api/modules/failed"] = {
    failed: [{ name: "mod-shop", reason: "migration 14 failed" }],
  };
  routes["POST /api/settings/rollback"] = {};
  const node = await draw(<SettingsUpdates />);
  const text = node.textContent ?? "";
  expect(text).toContain("A module did not start");
  expect(text).toContain("mod-shop — migration 14 failed");
  expect(text).toContain("The new image would not start.");
  await press(node, "Go back to 2.0.0");
  expect(sent("POST", "/api/settings/rollback")).toEqual([]);
  expect(node.textContent).toContain("Your data is not changed");
  // The confirming button is the second saying so.
  const confirm = [...node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Go back to 2.0.0",
  );
  await act(async () => confirm.at(-1)?.click());
  await quiet(node);
  expect(sent("POST", "/api/settings/rollback")).toHaveLength(1);
});

test("a version set by the deploy offers no button", async () => {
  updates({ managedExternally: true });
  const node = await draw(<SettingsUpdates />);
  expect(node.textContent).toContain(
    "This instance's version is set by its deploy rather than from here.",
  );
  expect(button(node, "Check for updates")).toBeUndefined();
});

/**
 * A stand-in is not a choice.
 *
 * With no country yet, US sales tax is shown as a fallback. A UK business
 * ticked UK VAT beside it, saved both, and got the 1099 screen with it.
 */
test("the first regime ticked replaces a fallback nobody chose", async () => {
  business_();
  routes["/api/tax-regimes"] = {
    ...(routes["/api/tax-regimes"] as object),
    madeChoice: false,
  };
  const node = await draw(<Settings />);
  expect(node.textContent).toContain("Nobody has chosen yet");
  await act(async () => regime(node, "UK VAT").click());
  await quiet(node);
  expect(sent("PUT", "/api/tax-regimes")).toEqual([{ regimes: ["uk-vat"] }]);
});

/**
 * A Canadian business is asked for its GST/HST number by that name.
 *
 * The field said "Tax number" above one called "QST number". And the QST
 * number came back whole while the GST/HST number beside it was hidden.
 */
test("a Canadian business's two numbers are named, and both are hidden", async () => {
  business_({
    countryCode: "CA",
    taxId: "\u2022\u2022\u2022\u20220001",
    qstNumber: "\u2022\u2022\u2022\u20220002",
  });
  const node = await draw(<Settings />);
  expect(box(node, "GST/HST number").value).toBe(
    "\u2022\u2022\u2022\u20220001",
  );
  const qst = box(node, "QST number");
  expect(qst.closest("label")?.textContent).toContain(
    "Hidden for safety. Type a new one to replace it.",
  );
});
