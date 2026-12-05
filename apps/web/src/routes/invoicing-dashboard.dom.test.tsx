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
import { InvoicingDashboard } from "./invoicing-dashboard";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The invoicing dashboard: the figures, what is late, what is unsent, and the
 * tax thresholds a business may be about to cross.
 *
 * It said "1 days" of an invoice one day late — the count was printed with a
 * fixed plural, and a day late is the commonest lateness there is.
 */
let answers: Record<string, unknown> = {};
let refuse = false;

const realFetch = globalThis.fetch;
beforeEach(() => {
  refuse = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input).split("?")[0] ?? "";
    if (refuse && path === "/api/invoicing/dashboard") {
      return new Response(JSON.stringify({ error: "The ledger is busy." }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(answers[path] ?? {}), {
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
          initial={{ moduleId: "invoicing", title: "Dashboard" }}
        >
          <InvoicingDashboard />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  // Until the screen is past its loading line: the shared runner is many
  // times slower than a laptop, and one fixed wait was not enough there.
  for (let i = 0; i < 100; i++) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 30));
    });
    if (!node.textContent?.includes("Loading…")) break;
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

const busy = {
  figures: [
    { label: "Owed to you", value: 125_000, kind: "money" },
    { label: "Unpaid", value: 1_204, kind: "count" },
    { label: "Best customer", value: "Harbour Bakery", kind: "text" },
  ],
  months: [],
  late: [
    {
      id: "i1",
      number: "INV-0007",
      contactId: "c1",
      contactName: "Harbour Bakery",
      totalCents: 45_000,
      dueDate: "2026-12-04T00:00:00.000Z",
      daysLate: 1,
    },
    {
      id: "i2",
      number: "INV-0003",
      contactId: null,
      contactName: null,
      totalCents: 9_900,
      dueDate: "2026-11-05T00:00:00.000Z",
      daysLate: 30,
    },
  ],
  drafts: [
    {
      id: "i3",
      number: "INV-0009",
      contactId: "c2",
      contactName: "Kestrel Media",
      totalCents: 2_500,
      issueDate: "2026-12-01T00:00:00.000Z",
    },
  ],
};

test("the figures, the late invoices and the drafts are all on it", async () => {
  answers = {
    "/api/invoicing/dashboard": busy,
    "/api/invoicing/distance-sales": { applies: false },
    "/api/invoicing/us-nexus": { states: [] },
    "/api/money/books": {
      months: [{ month: "2026-11", incomeCents: 80_000, expenseCents: 20_000 }],
      month: { incomeCents: 80_000, expenseCents: 30_000, netCents: 50_000 },
    },
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("$1,250.00");
  expect(text).toContain("1,204");
  expect(text).toContain("Harbour Bakery");
  expect(text).toContain("INV-0007");
  expect(text).toContain("1 day");
  expect(text).not.toContain("1 days");
  expect(text).toContain("30 days");
  expect(text).toContain("INV-0009");
  expect(text).toContain("Kestrel Media");
  // This month's books, and the chart because something moved.
  expect(text).toContain("This month");
  expect(text).toContain("$500.00");
  expect(text).toContain("Income and expenses");
  stop();
});

test("a quiet business is told nothing is late and nothing is waiting", async () => {
  answers = {
    "/api/invoicing/dashboard": {
      figures: [],
      months: [],
      late: [],
      drafts: [],
    },
    "/api/invoicing/us-nexus": { states: [] },
    "/api/money/books": {
      months: [{ month: "2026-11", incomeCents: 0, expenseCents: 0 }],
      month: { incomeCents: 0, expenseCents: 0, netCents: 0 },
    },
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Nothing is late");
  expect(text).toContain("No drafts waiting");
  // No movement, no chart of zeros.
  expect(text).not.toContain("Income and expenses");
  stop();
});

test("thresholds being crossed are said above everything else", async () => {
  answers = {
    "/api/invoicing/dashboard": busy,
    "/api/invoicing/distance-sales": {
      applies: true,
      exceeded: true,
      advice: "Register for the one-stop shop.",
      warning: "You have passed the EU distance-selling threshold.",
    },
    "/api/invoicing/us-nexus": {
      states: [
        { state: "TX", status: "over", advice: "Register in Texas." },
        { state: "CA", status: "approaching", advice: "California is close." },
        { state: "NY", status: "under", advice: "New York is far off." },
      ],
    },
    "/api/money/books": {
      months: [],
      month: { incomeCents: 0, expenseCents: 0, netCents: 0 },
    },
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("passed the EU distance-selling threshold");
  expect(text).toContain("Register for the one-stop shop.");
  expect(text).toContain("Register in Texas.");
  expect(text).toContain("California is close.");
  expect(text).not.toContain("New York is far off.");
  stop();
});

test("a dashboard that cannot load says so", async () => {
  refuse = true;
  const { node, stop } = await draw();
  expect(node.textContent).toContain("The ledger is busy.");
  stop();
});
