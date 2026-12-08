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
import { Invoices } from "./invoices";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The invoice list, as somebody chasing money reads it.
 *
 * Nothing loaded this screen in a test, so every word on it — which invoice is
 * overdue, what is still owed, whether a merge is offered — was checked only by
 * looking at it. These read the rows, the tabs and the two bulk actions back.
 */
function invoice(over: Record<string, unknown>) {
  return {
    id: "inv-1",
    number: "INV-0001",
    kind: "invoice",
    contactId: "c1",
    contactName: "Harbour Bakery",
    status: "issued",
    currency: "USD",
    issueDate: "2026-11-02T00:00:00.000Z",
    dueDate: "2026-11-30T00:00:00.000Z",
    subtotalCents: 12_000,
    discountCents: 0,
    taxCents: 0,
    totalCents: 12_000,
    paidCents: 0,
    creditedCents: 0,
    balanceCents: 12_000,
    overdue: false,
    viewCount: 0,
    firstViewedAt: null,
    published: true,
    tags: [],
    deletedAt: null,
    ...over,
  };
}

let rows: unknown[] = [];
let calls: { url: string; method: string }[] = [];
let refuseDeleteOf = "";
/** A delete that fails the way a crash does: a 500 with no sentence. */
let crashOn = "";

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  refuseDeleteOf = "";
  crashOn = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (path === "/api/invoices" && method === "GET") {
      body = { invoices: rows, total: rows.length, billedCents: 54_300 };
    } else if (path === "/api/invoices/counts") {
      body = { counts: { all: 3, unpaid: 2, overdue: 1 } };
    } else if (path === "/api/tags") {
      body = { tags: [] };
    } else if (path === "/api/invoices/a" && method === "GET") {
      body = { contact: { name: "Harbour Bakery", email: "ap@harbour.test" } };
    } else if (path === "/api/invoices/consolidate") {
      body = { invoice: { id: "inv-9", number: "INV-0009" } };
    } else if (
      method === "DELETE" &&
      refuseDeleteOf &&
      path.endsWith(refuseDeleteOf)
    ) {
      status = 403;
      body = { error: "Not yours to delete" };
    } else if (method === "DELETE" && crashOn && path.endsWith(crashOn)) {
      status = 500;
      body = {};
    }
    return new Response(JSON.stringify(body), {
      status,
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
          initial={{ moduleId: "invoicing", title: "Invoices" }}
        >
          <Invoices />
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

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

test("each row says what is owed and whether it is late", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001", overdue: true }),
    invoice({
      id: "b",
      number: "INV-0002",
      status: "partial",
      paidCents: 2_000,
      balanceCents: 10_000,
    }),
    invoice({
      id: "c",
      number: "INV-0003",
      status: "paid",
      paidCents: 12_000,
      balanceCents: 0,
    }),
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";

  expect(text).toContain("INV-0001");
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("Overdue");
  expect(text).toContain("Part paid");
  expect(text).toContain("Paid");
  expect(text).toContain("$120.00");
  expect(text).toContain("$100.00");
  // The total billed and how many, from the server rather than this page.
  expect(text).toContain("$543.00 across 3");
  // The tab counts, beside their names.
  expect(node.textContent).toContain("Unpaid2Overdue1");
  stop();
});

test("an empty list says how to start, not that something broke", async () => {
  rows = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Nothing here");
  expect(node.textContent).toContain("Raise an invoice");
  stop();
});

test("two ticked drafts can be merged, and the merge sends both", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001", status: "draft" }),
    invoice({ id: "b", number: "INV-0002", status: "draft" }),
  ];
  const { node, stop } = await draw();
  expect(node.textContent).not.toContain("Merge into one");

  for (const n of ["INV-0001", "INV-0002"]) {
    const box = node.querySelector<HTMLInputElement>(
      `[aria-label="Select ${n}"]`,
    );
    act(() => box?.click());
  }
  expect(node.textContent).toContain("2 selected");
  const merge = button(node, "Merge into one");
  expect(merge).toBeDefined();
  await act(async () => merge?.click());
  await settle();

  const sent = calls.find((c) => c.url === "/api/invoices/consolidate");
  expect(sent?.method).toBe("POST");
  expect(node.textContent).not.toContain("2 selected");
  stop();
});

test("a ticked issued invoice is not offered for merging", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001", status: "draft" }),
    invoice({ id: "b", number: "INV-0002", status: "issued" }),
  ];
  const { node, stop } = await draw();
  for (const n of ["INV-0001", "INV-0002"]) {
    act(() =>
      node
        .querySelector<HTMLInputElement>(`[aria-label="Select ${n}"]`)
        ?.click(),
    );
  }
  expect(node.textContent).toContain("2 selected");
  expect(node.textContent).not.toContain("Merge into one");
  stop();
});

test("delete asks once more, then deletes each ticked invoice", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001" }),
    invoice({ id: "b", number: "INV-0002" }),
  ];
  const { node, stop } = await draw();
  for (const n of ["INV-0001", "INV-0002"]) {
    act(() =>
      node
        .querySelector<HTMLInputElement>(`[aria-label="Select ${n}"]`)
        ?.click(),
    );
  }
  act(() => button(node, "Delete")?.click());
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);

  await act(async () => button(node, "Really delete 2")?.click());
  await settle();
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
    "/api/invoices/a",
    "/api/invoices/b",
  ]);
  stop();
});

test("a delete refused part-way says how many went first", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001" }),
    invoice({ id: "b", number: "INV-0002" }),
  ];
  refuseDeleteOf = "/b";
  const { node, stop } = await draw();
  for (const n of ["INV-0001", "INV-0002"]) {
    act(() =>
      node
        .querySelector<HTMLInputElement>(`[aria-label="Select ${n}"]`)
        ?.click(),
    );
  }
  act(() => button(node, "Delete")?.click());
  await act(async () => button(node, "Really delete 2")?.click());
  await settle();
  expect(node.textContent).toContain("1 of 2 deleted");
  stop();
});

/**
 * And when the server says nothing at all. The fallback was the error's own
 * message, which for a bare 500 is the request's log line
 * ("DELETE /api/invoices/b failed") — the thing this note exists to keep
 * off the screen.
 */
test("a delete that crashes part-way says so without the request line", async () => {
  rows = [
    invoice({ id: "a", number: "INV-0001" }),
    invoice({ id: "b", number: "INV-0002" }),
  ];
  crashOn = "/b";
  const { node, stop } = await draw();
  for (const n of ["INV-0001", "INV-0002"]) {
    act(() =>
      node
        .querySelector<HTMLInputElement>(`[aria-label="Select ${n}"]`)
        ?.click(),
    );
  }
  act(() => button(node, "Delete")?.click());
  await act(async () => button(node, "Really delete 2")?.click());
  await settle();
  expect(node.textContent).toContain(
    "1 of 2 deleted, then: the next one failed",
  );
  expect(node.textContent).not.toContain("/api/invoices");
  stop();
});

test("a draft's menu offers issuing it, and issuing posts to its own route", async () => {
  rows = [invoice({ id: "a", number: "INV-0001", status: "draft" })];
  const { node, stop } = await draw();
  act(() =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0001"]')
      ?.click(),
  );
  const text = document.body.textContent ?? "";
  expect(text).toContain("Edit");
  expect(text).toContain("Void it");
  expect(text).not.toContain("Raise a credit note");

  await act(async () => button(document.body, "Issue it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/invoices/a/issue",
    method: "POST",
  });
  stop();
});

/**
 * The row's menu sends too, and asks first with the address it would go to,
 * which the row does not carry.
 */
test("an invoice is sent from its row, after being asked; a void one is not", async () => {
  rows = [invoice({ id: "a", number: "INV-0001", published: false })];
  const { node, stop } = await draw();
  act(() =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0001"]')
      ?.click(),
  );
  await act(async () => button(document.body, "Send it")?.click());
  await settle();
  const dialog = document.querySelector("dialog[open]") as Element;
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  expect(dialog.textContent).toContain("$120.00");
  expect(dialog.textContent).toContain("to Harbour Bakery at ap@harbour.test");
  await act(async () => button(dialog, "Send it")?.click());
  await settle();
  expect(calls.filter((c) => c.method === "POST")).toEqual([
    { url: "/api/invoices/a/send", method: "POST" },
  ]);
  stop();

  rows = [invoice({ id: "a", number: "INV-0001", status: "void" })];
  const gone = await draw();
  act(() =>
    gone.node
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0001"]')
      ?.click(),
  );
  expect(document.body.textContent).toContain("Duplicate");
  expect(document.body.textContent).not.toContain("Send again");
  expect(document.body.textContent).not.toContain("Send it");
  gone.stop();

  // A draft is dimmed, and says to issue it first: the route refuses it.
  calls = [];
  rows = [
    invoice({ id: "a", number: "INV-0001", status: "draft", published: false }),
  ];
  const draft = await draw();
  act(() =>
    draft.node
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0001"]')
      ?.click(),
  );
  const dimmed = button(document.body, "Send it");
  expect(dimmed?.disabled).toBe(true);
  expect(
    document.getElementById(dimmed?.getAttribute("aria-describedby") ?? "none")
      ?.textContent,
  ).toBe("Issue it first, then send it");
  await act(async () => dimmed?.click());
  await settle();
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  draft.stop();
});

test("a paid invoice is credited, never voided", async () => {
  rows = [
    invoice({
      id: "a",
      number: "INV-0001",
      status: "paid",
      paidCents: 12_000,
      balanceCents: 0,
    }),
  ];
  const { node, stop } = await draw();
  act(() =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="More for INV-0001"]')
      ?.click(),
  );
  const text = document.body.textContent ?? "";
  expect(text).toContain("Raise a credit note");
  expect(text).not.toContain("Void it");
  expect(text).not.toContain("Issue it");
  stop();
});
