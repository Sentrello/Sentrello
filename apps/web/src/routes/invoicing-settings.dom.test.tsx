import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { InvoicingSettings } from "./invoicing-settings";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The invoicing settings: tax rates, the catalogue, letterheads, chasing,
 * late fees and terms, and the Peppol access point.
 *
 * Money and tax go out of here in integer units — a rate in millionths, a
 * price and a fee in cents — so each test reads the body a button sends
 * rather than trusting the box it was typed into.
 */
const taxes = [
  {
    id: "tax-vat",
    name: "VAT 20%",
    ratePpm: 200_000,
    rateBp: 2000,
    categoryCode: "S",
    description: null,
    isDefault: true,
    active: true,
  },
  {
    id: "tax-qst",
    name: "QST",
    ratePpm: 99_750,
    rateBp: 997,
    categoryCode: "S",
    description: null,
    isDefault: false,
    active: true,
  },
  {
    id: "tax-old",
    name: "Old rate",
    ratePpm: null,
    rateBp: 1750,
    categoryCode: "Z",
    description: null,
    isDefault: false,
    active: false,
  },
];
const categories = [
  { code: "S", label: "Standard rate" },
  { code: "Z", label: "Zero rated" },
];
const items = [
  {
    id: "item-1",
    name: "Site survey",
    description: "Measured survey and a written report",
    sku: "SUR-01",
    unitPriceCents: 12_000,
    unit: "piece",
    kind: "service",
    taxDefinitionId: "tax-vat",
    active: true,
  },
  {
    id: "item-2",
    name: "Old survey",
    description: null,
    sku: null,
    unitPriceCents: 9_000,
    unit: "hour",
    kind: "service",
    taxDefinitionId: null,
    active: false,
  },
];
const billing = {
  settings: {
    defaultDueDays: 30,
    defaultPaymentTerms: "30 days net",
    paymentTermOptions: [
      { label: "Net 30", days: 30 },
      { label: "On receipt", days: 0 },
    ],
    units: ["piece", "hour"],
    lateFeeType: null,
    lateFeeValue: 0,
    lateFeeGraceDays: 7,
    overpaymentPolicy: "refuse",
    pricesIncludeTax: false,
  },
  rules: [
    {
      id: "r1",
      name: "Gentle nudge",
      daysOffset: -3,
      subject: "Invoice {{number}} is due soon",
      body: "Hello",
      active: false,
    },
    {
      id: "r2",
      name: "Fortnight late",
      daysOffset: 14,
      subject: "Invoice {{number}} is overdue",
      body: "Hello",
      active: true,
    },
  ],
};

let templates: unknown[] = [];
let peppol: unknown = { connection: null, providers: [] };
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    let body: unknown = {};
    if (method === "GET") {
      if (url === "/api/invoicing/taxes") body = { taxes, categories };
      else if (url === "/api/invoicing/items") body = { items };
      else if (url === "/api/invoicing/settings") body = billing;
      else if (url === "/api/invoicing/templates") body = { templates };
      else if (url === "/api/einvoice/connection") body = peppol;
    } else if (url === "/api/invoicing/templates" && method === "POST") {
      body = { template: { id: "tpl-new" } };
    } else if (url === "/api/einvoice/connection" && method === "PUT") {
      body = { name: "Harbour Bakery BV" };
    } else if (url === "/api/einvoice/connection/test") {
      body = { ok: true };
    }
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});
/*
 * Whatever a test drew is taken down here as well as by its own `stop()`,
 * so a failed assertion cannot leave a mounted root behind for every
 * later file to trip over.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  globalThis.fetch = realFetch;
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw() {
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
      <QueryClientProvider client={client}>
        <NavigationProvider
          initial={{ moduleId: "settings", title: "Invoicing settings" }}
        >
          <InvoicingSettings />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  // The cards below the first two start their own queries once drawn, and
  // the shared runner is many times slower than a laptop: wait for the
  // screen rather than for a fixed time.
  for (let i = 0; i < 100; i++) {
    await settle();
    const text = node.textContent ?? "";
    if (text && !text.includes("Loading…")) break;
  }
  await settle();
  // And on until the screen is past its loading line: the shared runner is
  // many times slower than a laptop, and a fixed wait alone was not enough.
  for (let i = 0; i < 100 && node.textContent?.includes("Loading…"); i++) {
    await settle();
  }
  return {
    node,
    stop: () => {
      // Unmounted here, or React's scheduled work outlives the DOM that
      // afterAll removes and fails the run with "window is not defined".
      act(() => root.unmount());
      client.clear();
      node.remove();
    },
  };
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

function labelled<T extends Element = HTMLInputElement>(
  node: ParentNode,
  label: string,
): T {
  const found = node.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`nothing labelled ${label}`);
  return found;
}

function placeheld(node: ParentNode, placeholder: string): HTMLInputElement {
  const found = node.querySelector<HTMLInputElement>(
    `[placeholder="${placeholder}"]`,
  );
  if (!found) throw new Error(`no box showing ${placeholder}`);
  return found;
}

async function press(el: HTMLElement | undefined) {
  if (!el) throw new Error("nothing to press");
  await act(async () => el.click());
  await settle();
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

/** A box saved when it is left: write into it, then move focus away. */
async function leave(box: HTMLInputElement, value: string) {
  await act(async () => {
    box.value = value;
    box.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
}

function sent(url: string, method: string) {
  const call = calls.filter((c) => c.url === url && c.method === method).at(-1);
  if (!call) throw new Error(`nothing was sent: ${method} ${url}`);
  return JSON.parse(call.body ?? "{}");
}

test("rates read as percentages, and a new one is sent in millionths", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("20%");
  expect(text).toContain("9.975%");
  expect(text).toContain("Standard rate");
  // The retired one is hidden until asked for.
  expect(text).not.toContain("Old rate");

  type(labelled(node, "Name of the tax rate"), " QST ");
  const add = () => labelled<HTMLButtonElement>(node, "Add it: the tax rate");
  // A blank rate was saved as 0%. It is asked for now; a nought is typed.
  await settle();
  expect(add().disabled).toBe(true);
  expect(node.textContent).toContain("Enter the rate.");
  // Under nought and over a hundred were refused only by the server, as
  // "not a tax rate", after the press.
  type(placeheld(node, "20"), "-5");
  await settle();
  expect(add().disabled).toBe(true);
  expect(node.querySelector("[data-unread]")?.textContent).toBe(
    "A percentage cannot be less than nought here.",
  );
  type(placeheld(node, "20"), "150");
  await settle();
  expect(add().disabled).toBe(true);
  expect(node.querySelector("[data-unread]")?.textContent).toBe(
    "A percentage is at most 100 here.",
  );
  type(placeheld(node, "20"), "9.975");
  type(placeheld(node, "US-TX"), " CA-QC ");
  await press(labelled(node, "Add it: the tax rate"));
  expect(sent("/api/invoicing/taxes", "POST")).toEqual({
    name: "QST",
    ratePpm: 99_750,
    categoryCode: "S",
    jurisdiction: "CA-QC",
  });

  await press(button(node, "Make it the default"));
  expect(sent("/api/invoicing/taxes/tax-qst", "PATCH")).toEqual({
    isDefault: true,
  });
  await press(labelled(node, "Retire the QST rate"));
  expect(
    calls.some(
      (c) => c.url === "/api/invoicing/taxes/tax-qst" && c.method === "DELETE",
    ),
  ).toBe(true);
  stop();
});

/**
 * A rate's jurisdiction is on its row, and can be put right there.
 *
 * It could be typed once, when the rate was added. A rate added with the box
 * left blank collected tax no return could place, and nothing on this screen
 * showed the blank or let anybody fill it.
 */
test("a rate with no jurisdiction can be given one on its row", async () => {
  const { node, stop } = await draw();
  const box = labelled(node, "Jurisdiction of the QST rate");
  expect(box.value).toBe("");
  type(box, " ca-qc ");
  await act(async () => {
    box.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
  expect(sent("/api/invoicing/taxes/tax-qst", "PATCH")).toEqual({
    jurisdiction: "CA-QC",
  });
  // Left as it was, nothing is sent.
  const before = calls.length;
  const other = labelled(node, "Jurisdiction of the VAT 20% rate");
  await act(async () => {
    other.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  expect(calls.length).toBe(before);
  stop();
});

/**
 * A default rate can be taken off, not only moved.
 *
 * The default rate showed a tick and nothing to press, so the only way to
 * have no default again was to retire the rate that held it.
 */
test("the default rate can be cleared", async () => {
  const { node, stop } = await draw();
  await press(button(node, "Clear the default"));
  expect(sent("/api/invoicing/taxes/tax-vat", "PATCH")).toEqual({
    isDefault: false,
  });
  stop();
});

test("retired rates and items come back when shown, and can be brought back", async () => {
  const { node, stop } = await draw();
  const show = [...node.querySelectorAll("label")]
    .find((l) => l.textContent?.includes("Show retired ones"))
    ?.querySelector("input");
  act(() => show?.click());
  const text = node.textContent ?? "";
  // 1750 basis points, read as millionths.
  expect(text).toContain("Old rate");
  expect(text).toContain("17.5%");
  expect(text).toContain("Zero rated");
  expect(text).toContain("Old survey");

  await press(labelled(node, "Bring back the Old rate rate"));
  expect(sent("/api/invoicing/taxes/tax-old", "PATCH")).toEqual({
    active: true,
  });
  await press(labelled(node, "Bring back Old survey"));
  expect(sent("/api/invoicing/items/item-2", "PATCH")).toEqual({
    active: true,
  });
  stop();
});

test("a catalogue item is sent with its price in cents", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Site survey");
  expect(text).toContain("Measured survey and a written report");
  expect(text).toContain("SUR-01");
  expect(text).toContain("$120.00");

  type(labelled(node, "Name of the item"), "Roof survey");
  type(placeheld(node, "120.00"), "-5");
  await settle();
  expect(labelled<HTMLButtonElement>(node, "Add it: the item").disabled).toBe(
    true,
  );
  expect(node.querySelector("[data-unread]")?.textContent).toBe(
    "An amount cannot be less than nought here.",
  );
  type(placeheld(node, "120.00"), "1,250.50");
  type(placeheld(node, "SUR-01"), "ROOF");
  type(placeheld(node, "Measured survey and a written report"), "Drone");
  await press(labelled(node, "Add it: the item"));
  expect(sent("/api/invoicing/items", "POST")).toEqual({
    name: "Roof survey",
    description: "Drone",
    sku: "ROOF",
    kind: "service",
    unitPriceCents: 125_050,
    unit: "piece",
    taxDefinitionId: null,
  });

  await press(labelled(node, "Retire Site survey"));
  expect(
    calls.some(
      (c) => c.url === "/api/invoicing/items/item-1" && c.method === "DELETE",
    ),
  ).toBe(true);
  stop();
});

test("reminders say when they fire, and can be added, switched and removed", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("3 days before it is due");
  expect(text).toContain("14 days after it is due");

  type(labelled(node, "Name of the reminder"), "Day of");
  type(
    [
      ...node.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]'),
    ].find((i) => i.value === "14") as HTMLInputElement,
    "0",
  );
  await press(button(node, "Add a reminder"));
  const rule = sent("/api/invoicing/reminders", "POST");
  expect(rule.name).toBe("Day of");
  expect(rule.daysOffset).toBe(0);
  expect(rule.active).toBe(true);
  expect(rule.body).toContain("{{link}}");

  await press(labelled(node, "Send Gentle nudge"));
  expect(sent("/api/invoicing/reminders/r1", "PATCH")).toEqual({
    active: true,
  });

  await press(labelled(node, "Remove the Fortnight late reminder"));
  await press(button(document.body, "Remove it"));
  expect(
    calls.some(
      (c) => c.url === "/api/invoicing/reminders/r2" && c.method === "DELETE",
    ),
  ).toBe(true);
  stop();
});

test("a late fee is saved in cents once its amount is left", async () => {
  const { node, stop } = await draw();
  const charge = [...node.querySelectorAll("select")].find((s) =>
    s.textContent?.includes("A percentage"),
  ) as HTMLSelectElement;
  await choose(charge, "amount");
  // Choosing a kind writes nothing until there is an amount to charge.
  expect(
    calls.some(
      (c) => c.url === "/api/invoicing/settings" && c.method === "PUT",
    ),
  ).toBe(false);
  expect(node.textContent).toContain("Nothing is charged until you set this.");

  await leave(labelled(node, "Late fee"), "25");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    lateFeeType: "amount",
    lateFeeValue: 2_500,
  });
  await leave(labelled(node, "Grace period"), "10");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    lateFeeType: "amount",
    lateFeeGraceDays: 10,
  });

  // Back to nothing switches it off at once.
  await choose(charge, "");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    lateFeeType: null,
    lateFeeValue: 0,
  });
  stop();
});

test("terms, due days, overpayment, tax basis and units each save on their own", async () => {
  const { node, stop } = await draw();
  await leave(labelled(node, "Days to pay"), "14");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    defaultDueDays: 14,
  });
  await leave(labelled(node, "Default payment terms"), "14 days net");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    defaultPaymentTerms: "14 days net",
  });

  const overpay = [...node.querySelectorAll("select")].find((s) =>
    s.textContent?.includes("Refuse the excess"),
  ) as HTMLSelectElement;
  await choose(overpay, "credit");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    overpaymentPolicy: "credit",
  });
  await choose(
    labelled<HTMLSelectElement>(node, "How you quote prices"),
    "inclusive",
  );
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    pricesIncludeTax: true,
  });

  await leave(labelled(node, "Term 1 days"), "45");
  expect(sent("/api/invoicing/settings", "PUT").paymentTermOptions).toEqual([
    { label: "Net 30", days: 45 },
    { label: "On receipt", days: 0 },
  ]);
  await leave(labelled(node, "Term 2 name"), "  Due now ");
  expect(sent("/api/invoicing/settings", "PUT").paymentTermOptions[1]).toEqual({
    label: "Due now",
    days: 0,
  });
  await press(labelled(node, "Remove the On receipt payment term"));
  expect(sent("/api/invoicing/settings", "PUT").paymentTermOptions).toEqual([
    { label: "Net 30", days: 30 },
  ]);
  await press(button(node, "Add terms"));
  expect(
    sent("/api/invoicing/settings", "PUT").paymentTermOptions.at(-1),
  ).toEqual({ label: "New terms", days: 30 });

  await leave(labelled(node, "Units"), "piece, hour, , day ");
  expect(sent("/api/invoicing/settings", "PUT")).toEqual({
    units: ["piece", "hour", "day"],
  });
  stop();
});

test("the first letterhead started from a sample becomes the default", async () => {
  templates = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain(
    "Nothing set up, so documents go out plain.",
  );
  await press(labelled(node, "Start from this: Modern"));
  expect(sent("/api/invoicing/templates", "POST")).toEqual({
    name: "Modern",
    layout: "modern",
    accentColor: "#0f766e",
    footerNote: "Thank you — please quote the invoice number when you pay.",
  });
  expect(
    calls.some(
      (c) =>
        c.url === "/api/invoicing/templates/tpl-new/default" &&
        c.method === "POST",
    ),
  ).toBe(true);
  stop();
});

test("a new letterhead is saved from the form", async () => {
  templates = [];
  const { node, stop } = await draw();
  await press(button(node, "New letterhead"));
  const name = [...node.querySelectorAll("label")]
    .find((l) => l.textContent?.startsWith("NameOnly you see this."))
    ?.querySelector("input") as HTMLInputElement;
  type(name, "Plain");
  await choose(
    [...node.querySelectorAll("select")].find((s) =>
      s.textContent?.includes("A4"),
    ) as HTMLSelectElement,
    "a4",
  );
  await press(button(node, "Save"));
  expect(sent("/api/invoicing/templates", "POST")).toEqual({
    name: "Plain",
    accentColor: "#1d4ed8",
    paperSize: "a4",
    layout: "classic",
    headerNote: "",
    footerNote: "",
  });
  stop();
});

test("an existing letterhead is edited against the version it was opened at", async () => {
  templates = [
    {
      id: "tpl-1",
      name: "Main",
      accentColor: "#112233",
      headerNote: null,
      footerNote: "Thanks",
      paperSize: "a4",
      layout: "classic",
      logoPath: null,
      isDefault: true,
      updatedAt: "2026-11-30T10:00:00.000Z",
    },
    {
      id: "tpl-2",
      name: "Spare",
      accentColor: null,
      headerNote: null,
      footerNote: null,
      paperSize: "letter",
      layout: "compact",
      logoPath: null,
      isDefault: false,
    },
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Used by default");
  expect(text).toContain("A4");
  expect(text).toContain("Letter");

  await press(button(node, "Use this one"));
  expect(
    calls.some(
      (c) =>
        c.url === "/api/invoicing/templates/tpl-2/default" &&
        c.method === "POST",
    ),
  ).toBe(true);

  await press(labelled(node, "Edit Main"));
  await press(button(node, "Save"));
  expect(sent("/api/invoicing/templates/tpl-1", "PATCH")).toEqual({
    name: "Main",
    accentColor: "#112233",
    paperSize: "a4",
    layout: "classic",
    headerNote: "",
    footerNote: "Thanks",
    expectedUpdatedAt: "2026-11-30T10:00:00.000Z",
  });

  await press(labelled(node, "Delete Spare"));
  await press(button(document.body, "Delete it"));
  expect(
    calls.some(
      (c) =>
        c.url === "/api/invoicing/templates/tpl-2" && c.method === "DELETE",
    ),
  ).toBe(true);
  templates = [];
  stop();
});

test("an access point is connected with its key, sandbox by default", async () => {
  peppol = {
    connection: null,
    providers: [{ id: "ap-one", label: "Access Point One" }],
  };
  const { node, stop } = await draw();
  await press(button(node, "Connect an access point"));
  expect(button(node, "Connect")?.disabled).toBe(true);
  type(labelled(node, "Legal entity id"), "12345");
  type(labelled(node, "API key"), "key-abc");
  await press(button(node, "Connect"));
  expect(sent("/api/einvoice/connection", "PUT")).toEqual({
    provider: "ap-one",
    apiKey: "key-abc",
    legalEntityId: "12345",
    sandbox: true,
  });
  stop();
});

test("a connected access point can be tested and disconnected", async () => {
  peppol = {
    connection: {
      provider: "ap-one",
      legalEntityId: "12345",
      sandbox: false,
      keyHint: "c0de",
      checkedAt: null,
      lastError: "The key was refused.",
    },
    providers: [{ id: "ap-one", label: "Access Point One" }],
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Access Point One");
  expect(text).toContain("…c0de");
  expect(text).toContain("Live");
  expect(text).toContain("The key was refused.");

  await press(button(node, "Test the connection"));
  expect(node.textContent).toContain("The key still works.");

  await press(button(node, "Disconnect"));
  await press(
    [...document.body.querySelectorAll("dialog button")].find(
      (b) => b.textContent === "Disconnect",
    ) as HTMLElement,
  );
  expect(
    calls.some(
      (c) => c.url === "/api/einvoice/connection" && c.method === "DELETE",
    ),
  ).toBe(true);
  peppol = { connection: null, providers: [] };
  stop();
});
