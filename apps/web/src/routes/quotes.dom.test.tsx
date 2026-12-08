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
import { Quotes } from "./quotes";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The quotes list, and the one decision on it that raises bills.
 *
 * A quote turns into an invoice once — the menu says "Already invoiced"
 * afterwards rather than offering a second bill for the same work — or into
 * a schedule of installments that has to come to exactly 100% before it can
 * be raised. Both are read back here from what the screen draws and sends.
 */
function quote(over: Record<string, unknown>) {
  return {
    id: "q1",
    number: "QUO-0001",
    contactId: "c1",
    contactName: "Harbour Bakery",
    status: "sent",
    currency: "USD",
    issueDate: "2026-11-02T00:00:00.000Z",
    validUntil: "2026-12-02T00:00:00.000Z",
    totalCents: 90_000,
    expired: false,
    published: false,
    firstViewedAt: null,
    viewCount: 0,
    convertedInvoiceId: null,
    deletedAt: null,
    ...over,
  };
}

let rows: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    if (path === "/api/quotes") {
      body = { quotes: rows, total: rows.length };
    } else if (path === "/api/quotes/counts") {
      body = { counts: { all: rows.length, sent: 1 } };
    } else if (path === "/api/quotes/q1") {
      // The address a send would go to, asked for when sending is.
      body = {
        contact: { name: "Harbour Bakery", email: "hello@harbour.test" },
      };
    } else if (path.endsWith("/convert")) {
      body = {
        invoice: { id: "inv-1", number: "INV-0001" },
        invoices: [{ id: "inv-1", number: "INV-0001" }],
      };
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
        <NavigationProvider initial={{ moduleId: "quotes", title: "Quotes" }}>
          <Quotes />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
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

function openMenu(node: ParentNode, number: string) {
  act(() =>
    node
      .querySelector<HTMLButtonElement>(`[aria-label="More for ${number}"]`)
      ?.click(),
  );
}

test("each quote says whether it is still open, expired or invoiced", async () => {
  rows = [
    quote({ id: "a", number: "QUO-0001" }),
    quote({ id: "b", number: "QUO-0002", expired: true }),
    quote({ id: "c", number: "QUO-0003", convertedInvoiceId: "inv-7" }),
    quote({ id: "d", number: "QUO-0004", status: "declined" }),
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("$900.00");
  expect(text).toContain("Sent");
  expect(text).toContain("Expired");
  expect(text).toContain("Invoiced");
  expect(text).toContain("Declined");
  stop();
});

test("an invoiced quote offers no second conversion", async () => {
  rows = [quote({ convertedInvoiceId: "inv-7" })];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  const text = document.body.textContent ?? "";
  expect(text).toContain("Already invoiced");
  expect(text).not.toContain("Turn into an invoice");
  expect(text).not.toContain("Edit");
  stop();
});

test("turning a quote into an invoice posts to its convert route", async () => {
  rows = [quote({})];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  await act(async () => button(document.body, "Turn into an invoice")?.click());
  await settle();
  // Asked first: it is an open invoice in the books the moment it is raised.
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  expect(dialog.textContent).toContain("Turn QUO-0001 into an invoice?");
  expect(dialog.textContent).toContain(", to Harbour Bakery, for $900.00");
  expect(dialog.querySelector("[data-expired-note]")).toBeNull();
  await act(async () => button(dialog, "Raise the invoice")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/quotes/q1/convert",
    method: "POST",
    body: undefined,
  });
  stop();
});

test("a draft can be sent; a sent one is not offered sending again", async () => {
  rows = [quote({ status: "draft" })];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  await act(async () => button(document.body, "Send it")?.click());
  await settle();
  // Asked first, with the address it is about to go to.
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  expect(dialog.textContent).toContain(
    "to Harbour Bakery at hello@harbour.test",
  );
  await act(async () => button(dialog, "Send it")?.click());
  await settle();
  expect(calls.some((c) => c.url === "/api/quotes/q1/send")).toBe(true);
  stop();

  rows = [quote({ status: "sent" })];
  const again = await draw();
  openMenu(again.node, "QUO-0001");
  expect(document.body.textContent).not.toContain("Send it");
  again.stop();
});

test("installments must add up to the whole before they can be raised", async () => {
  rows = [quote({})];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  act(() => button(document.body, "Split into installments")?.click());

  expect(node.textContent).toContain("Split QUO-0001 into installments");
  expect(node.textContent).toContain("100.00% of $900.00");
  const raise = button(node, "Create 2 draft invoices");
  expect(raise?.disabled).toBe(false);

  const first = node.querySelector<HTMLInputElement>(
    '[aria-label="Installment 1 percentage"]',
  );
  if (!first) throw new Error("no share box");
  type(first, "40");
  expect(node.textContent).toContain("90.00% of $900.00 — has to come to 100%");
  expect(button(node, "Create 2 draft invoices")?.disabled).toBe(true);

  // Three equal parts: the last one takes the odd penny.
  act(() => button(node, "Three equal parts")?.click());
  expect(node.textContent).toContain("100.00% of $900.00");
  await act(async () => button(node, "Create 3 draft invoices")?.click());
  await settle();

  const sent = calls.find((c) => c.url === "/api/quotes/q1/convert");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    instalments: [
      { shareBp: 3333, dueInDays: 0 },
      { shareBp: 3333, dueInDays: 30 },
      { shareBp: 3334, dueInDays: 60 },
    ],
  });
  stop();
});

test("an amount typed for an installment becomes its share of the quote", async () => {
  rows = [quote({})];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  act(() => button(document.body, "Split into installments")?.click());

  const amount = node.querySelector<HTMLInputElement>(
    '[aria-label="Installment 1 amount"]',
  );
  if (!amount) throw new Error("no amount box");
  // $300 of $900 is a third.
  type(amount, "300");
  const share = node.querySelector<HTMLInputElement>(
    '[aria-label="Installment 1 percentage"]',
  );
  expect(share?.value).toBe("33.33");
  stop();
});

/** Late is allowed, and said: the date it lapsed is in the question. */
test("converting an expired quote from the list says when it expired", async () => {
  rows = [quote({ expired: true })];
  const { node, stop } = await draw();
  openMenu(node, "QUO-0001");
  await act(async () => button(document.body, "Turn into an invoice")?.click());
  await settle();
  expect(
    document.querySelector("dialog[open] [data-expired-note]")?.textContent,
  ).toContain("This quote expired on Dec 2, 2026.");
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  stop();
});
