import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { setGrants } from "../lib/api";
import { NavigationProvider, useNavigation } from "../lib/navigation";
import { Quotes } from "./quotes";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * A quote, opened to be read.
 *
 * Pressing a quote's number used to open the editor, the only screen a quote
 * had. These press the number the way somebody would and read what is drawn:
 * the document, the taxes in the order the server hands them over, and only
 * the actions the server would go on to accept.
 */
const row = {
  id: "q1",
  number: "QUO-0001",
  contactId: "c1",
  contactName: "François Côté",
  status: "draft",
  currency: "CAD",
  issueDate: "2026-11-02T00:00:00.000Z",
  validUntil: "2026-12-02T00:00:00.000Z",
  totalCents: 114_975,
  expired: false,
  published: false,
  firstViewedAt: null,
  viewCount: 0,
  convertedInvoiceId: null as string | null,
  deletedAt: null,
};

function detail(over: Record<string, unknown> = {}) {
  return {
    quote: {
      ...row,
      subtotalCents: 100_000,
      discountCents: 0,
      taxCents: 14_975,
      notes: "Delivery in the new year.",
      shareToken: null,
      templateId: null,
      discountType: null,
      discountValue: null,
      updatedAt: "2026-11-02T10:00:00.000Z",
      ...over,
    },
    lines: [
      {
        id: "l1",
        description: "Oak shelving",
        quantityMilli: 1000,
        unitPriceCents: 100_000,
        unit: "piece",
        taxDefinitionId: null,
        taxes: null,
      },
    ],
    // The order `bandsAsPrinted` answers in, whatever order the rows were
    // written in: the federal tax first.
    bands: [
      { id: "b-gst", name: "GST", rateBp: 500, taxCents: 5_000 },
      { id: "b-qst", name: "QST", rateBp: 998, taxCents: 9_975 },
    ],
    contact: {
      id: "c1",
      name: "François Côté",
      email: "francois@cote.test" as string | null,
      companyId: "co1",
    },
    buyer: {
      name: "François Côté",
      company: "Côté Menuiserie",
      address: "12 rue Saint-Paul\nMontréal QC H2Y 1G1\nCanada",
    },
    invoice: null as { id: string; number: string } | null,
    expired: false,
  };
}

let one = detail();
let calls: { url: string; method: string }[] = [];
let refuse = "";

const realFetch = globalThis.fetch;
beforeEach(() => {
  one = detail();
  calls = [];
  refuse = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET" });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (refuse && path === refuse) {
      status = 409;
      body = { error: "The books are closed for that day." };
    } else if (path === "/api/quotes/q1/convert") {
      body = { invoice: { id: "inv-9", number: "INV-0009" } };
    } else if (path === "/api/quotes") body = { quotes: [one.quote], total: 1 };
    else if (path === "/api/quotes/counts") body = { counts: { all: 1 } };
    else if (path === "/api/quotes/q1") body = one;
    // The one answer the editor cannot draw without.
    else if (path === "/api/invoicing/settings")
      body = { settings: { paymentTermOptions: [], units: ["piece"] } };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  globalThis.fetch = realFetch;
  setGrants(undefined);
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function until(node: HTMLElement, ready: () => boolean) {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
  if (!ready()) throw new Error(`never arrived: ${node.textContent}`);
}

/** Where the shell has been sent, so a link can be read as well as seen. */
let at: { moduleId: string; recordId?: string; title: string } | null = null;
function Where() {
  at = useNavigation().current;
  return null;
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

/** The quotes list, with QUO-0001's number pressed. */
async function opened() {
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
        <NavigationProvider initial={{ moduleId: "quotes", title: "Quotes" }}>
          <Where />
          <Quotes />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  await until(node, () => Boolean(button(node, "QUO-0001")));
  await act(async () => button(node, "QUO-0001")?.click());
  await until(node, () => Boolean(node.textContent?.includes("Total")));
  return node;
}

test("pressing a draft quote shows it, and Edit opens the editor", async () => {
  const node = await opened();

  // The document, not a form: nothing here can be typed into.
  expect(node.querySelector("input, textarea, select")).toBeNull();
  expect(node.textContent).toContain("Quote QUO-0001");
  expect(node.textContent).toContain("Draft");
  expect(node.textContent).toContain("valid until");
  expect(node.textContent).toContain("Côté Menuiserie");
  expect(node.textContent).toContain("12 rue Saint-Paul");
  expect(node.textContent).toContain("Oak shelving");
  expect(node.textContent).toContain("Delivery in the new year.");

  const edit = button(node, "Edit");
  expect(edit?.disabled).toBe(false);
  await act(async () => edit?.click());
  await until(node, () => Boolean(button(node, "Save changes")));
  expect(node.querySelector("input")).not.toBeNull();
});

test("a converted quote offers no Edit and links to its invoice", async () => {
  one = detail({ status: "accepted", convertedInvoiceId: "inv-9" });
  one.invoice = { id: "inv-9", number: "INV-0009" };
  const node = await opened();

  expect(node.textContent).toContain("Invoiced");
  // Neither of the two things the server refuses from here on.
  expect(button(node, "Edit")).toBeUndefined();
  expect(button(node, "Turn into an invoice")).toBeUndefined();

  await act(async () => button(node, "INV-0009")?.click());
  expect(at).toMatchObject({ moduleId: "invoicing", recordId: "inv-9" });
});

test("somebody who may not change a quote cannot reach the editor", async () => {
  setGrants({ invoicing: ["read"] }, ["invoicing"]);
  const node = await opened();

  // Dimmed with its reason, the way every control in the product is, rather
  // than hidden: pressing it goes nowhere and asks the server nothing.
  const edit = button(node, "Edit");
  expect(edit?.disabled).toBe(true);
  await act(async () => edit?.click());
  expect(button(node, "Save changes")).toBeUndefined();
  for (const label of ["Send it", "Copy a link", "Turn into an invoice"]) {
    expect(button(node, label)?.disabled).toBe(true);
  }
  expect(calls.every((call) => call.method === "GET")).toBe(true);
});

test("GST prints above QST, in the order the server answers", async () => {
  const node = await opened();
  const printed = [...node.querySelectorAll("[data-band]")].map(
    (band) => band.querySelector("td")?.textContent,
  );
  expect(printed).toEqual(["GST", "QST"]);
});

test("a quote past its last day says so", async () => {
  one = detail({ status: "sent" });
  one.expired = true;
  const node = await opened();
  expect(node.textContent).toContain("Expired");
});

/**
 * A quote that was emailed says so.
 *
 * The email carried a link and this screen said "No link sent": it reads
 * whether the quote's own page is up, and sending did not put it up. Sending
 * does now, so a sent quote reads "Not opened yet" and can be printed; one
 * sent before then says it was sent, and how to get the copy that prints.
 */
test("a sent quote never says no link was sent", async () => {
  one = detail({ status: "sent", published: true, shareToken: "tok123" });
  let node = await opened();
  expect(node.textContent).toContain("Not opened yet");
  expect(node.textContent).not.toContain("No link sent");
  const print = [...node.querySelectorAll("a")].find(
    (a) => a.textContent === "Print or save as PDF",
  );
  expect(print?.getAttribute("href")).toBe("/share/quote/tok123");
  expect(node.querySelector("[data-print-hint]")).toBeNull();
  for (const undo of left.splice(0)) undo();

  // Emailed by an earlier version: sent, with no page of its own.
  one = detail({ status: "sent" });
  node = await opened();
  expect(node.textContent).toContain("Sent by email");
  expect(node.textContent).not.toContain("No link sent");
  expect(node.querySelector("[data-print-hint]")?.textContent).toContain(
    "copy a link first",
  );
  for (const undo of left.splice(0)) undo();

  // A draft has gone nowhere, and that is still what it says.
  one = detail();
  node = await opened();
  expect(node.textContent).toContain("No link sent");
});

/**
 * Sending and converting ask first.
 *
 * "Send it" emailed the customer on one press, and "Turn into an invoice"
 * put an open invoice in the books on one press. Each says what it will do,
 * to whom and for how much, and does nothing until that is confirmed.
 */
test("sending a quote asks first, naming the address it goes to", async () => {
  const node = await opened();
  const posts = () => calls.filter((call) => call.method === "POST");
  await act(async () => button(node, "Send it")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]");
  expect(posts()).toEqual([]);
  expect(dialog?.textContent).toContain("Send QUO-0001?");
  expect(dialog?.textContent).toContain("CA$1,149.75");
  expect(dialog?.textContent).toContain(
    "to François Côté at francois@cote.test",
  );
  await act(async () => button(dialog as Element, "Send it")?.click());
  await settle();
  expect(posts().map((call) => call.url)).toEqual(["/api/quotes/q1/send"]);
  expect(document.querySelector("dialog[open]")).toBeNull();
});

test("a quote for somebody with no address cannot be confirmed for sending", async () => {
  one = detail();
  one.contact.email = null;
  const node = await opened();
  await act(async () => button(node, "Send it")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(dialog.textContent).toContain(
    "There is no email address on file for François Côté.",
  );
  expect(button(dialog, "Send it")?.disabled).toBe(true);
});

test("turning a quote into an invoice asks first, and says when it has expired", async () => {
  one = detail({ status: "sent" });
  one.expired = true;
  const node = await opened();
  const posts = () => calls.filter((call) => call.method === "POST");
  // Still offered: a business does convert a quote after its last day.
  await act(async () => button(node, "Turn into an invoice")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(posts()).toEqual([]);
  expect(dialog.textContent).toContain("Turn QUO-0001 into an invoice?");
  expect(dialog.textContent).toContain(", to François Côté, for CA$1,149.75");
  expect(dialog.textContent).toContain("goes into your books straight away");
  expect(dialog.querySelector("[data-expired-note]")?.textContent).toContain(
    "This quote expired on Dec 2, 2026.",
  );
  await act(async () => button(dialog, "Raise the invoice")?.click());
  await settle();
  expect(posts().map((call) => call.url)).toEqual(["/api/quotes/q1/convert"]);
  expect(at).toMatchObject({ moduleId: "invoicing", recordId: "inv-9" });
});

test("a quote still in date is converted with no word about expiry, and a refusal stays in the dialog", async () => {
  refuse = "/api/quotes/q1/convert";
  const node = await opened();
  await act(async () => button(node, "Turn into an invoice")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(dialog.querySelector("[data-expired-note]")).toBeNull();
  await act(async () => button(dialog, "Raise the invoice")?.click());
  await settle();
  expect(document.querySelector("dialog[open]")?.textContent).toContain(
    "The books are closed for that day.",
  );
});
