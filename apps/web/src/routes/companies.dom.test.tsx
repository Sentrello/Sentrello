import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { NavigationProvider } from "../lib/navigation";
import { Companies, CompanyDetail } from "./companies";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The companies, as cards, and one company with everything hanging off it.
 *
 * Nothing loaded either screen in a test. The card counts the people beyond
 * the faces it draws and the deals in flight; the detail adds up what is open
 * with this customer, which is the figure a business wants off it. Both are
 * read back here, along with the filters reaching the server.
 */
function company(over: Record<string, unknown> = {}) {
  return {
    id: "co1",
    name: "Kestrel Media",
    website: "https://kestrel.test",
    logoPath: null,
    sector: "Publishing",
    size: 10,
    phone: "+1 555 0100",
    linkedinUrl: null,
    address: "1 Quay Street",
    city: "Portland",
    state: "OR",
    postcode: null,
    country: "US",
    revenue: null,
    description: "Prints catalogues.",
    taxIdentifier: null,
    contextLinks: null,
    ownerId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    contacts: [
      { id: "c1", name: "Marion Cole", avatarPath: null },
      { id: "c2", name: "Ben Birch", avatarPath: null },
    ],
    contactCount: 5,
    dealCount: 1,
    customValues: {},
    ...over,
  };
}

let rows: unknown[] = [];
let related: Record<string, unknown> = {};
let calls: { url: string; method: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (path === "/api/companies") {
      body = { companies: rows, total: rows.length };
    } else if (path === "/api/companies/co1/related") {
      body = related;
    } else if (path === "/api/crm/managers") {
      body = { managers: [] };
    } else if (path === "/api/crm/history") {
      body = { history: [] };
    } else if (path === "/api/crm/settings") {
      // Unanswered, so the screen falls back to its built-in stages.
      status = 404;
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

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw(screen: ReactNode, recordId?: string) {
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
          initial={{ moduleId: "companies", recordId, title: "Companies" }}
        >
          {screen}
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

test("a card names the company, its sector, the people beyond its faces and its deals", async () => {
  rows = [company()];
  const { node, stop } = await draw(<Companies />);
  const text = node.textContent ?? "";
  expect(text).toContain("Kestrel Media");
  expect(text).toContain("Publishing");
  // Two faces drawn, five people: three more.
  expect(text).toContain("+3");
  expect(text).toContain("1deal");
  stop();
});

test("an empty list says what a company is for", async () => {
  rows = [];
  const { node, stop } = await draw(<Companies />);
  expect(node.textContent).toContain("No companies yet");
  expect(node.textContent).toContain("groups the people who work there");
  stop();
});

test("a size filter reaches the server and the export alike", async () => {
  rows = [company()];
  const { node, stop } = await draw(<Companies />);
  await act(async () => button(node, "2–9 employees")?.click());
  await settle();
  expect(
    calls.some(
      (c) => c.url.startsWith("/api/companies?") && /size=10/.test(c.url),
    ),
  ).toBe(true);
  const exported = node.querySelector<HTMLAnchorElement>(
    'a[href^="/api/companies/export.csv"]',
  );
  expect(exported?.getAttribute("href")).toContain("size=10");
  stop();
});

test("grouping draws a heading per group with its whole count", async () => {
  rows = [
    company(),
    company({ id: "co2", name: "Ash & Co", sector: "Retail" }),
  ];
  const { node, stop } = await draw(<Companies />);
  const group = node.querySelector<HTMLSelectElement>(
    '[aria-label="Group by"]',
  );
  const groups = [
    { value: "Publishing", count: 12 },
    { value: "Retail", count: 4 },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const path = url.split("?")[0] ?? "";
    const body =
      path === "/api/companies"
        ? { companies: rows, total: 16, groups }
        : path === "/api/crm/managers"
          ? { managers: [] }
          : {};
    return new Response(JSON.stringify(body), {
      status: path === "/api/crm/settings" ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  await act(async () => {
    if (!group) return;
    group.value = "sector";
    group.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  const text = node.textContent ?? "";
  expect(text).toContain("Publishing12");
  expect(text).toContain("Retail4");
  stop();
});

test("the detail adds up what is open with this customer, leaving decided deals out", async () => {
  related = {
    company: company(),
    contacts: [{ id: "c1", name: "Marion Cole", title: "Operations" }],
    deals: [
      {
        id: "d1",
        name: "Spring catalogue",
        stage: "proposal",
        amountCents: 450_000,
      },
      {
        id: "d2",
        name: "Autumn flyers",
        stage: "opportunity",
        amountCents: 50_000,
      },
      { id: "d3", name: "Old brochure", stage: "won", amountCents: 900_000 },
    ],
    notes: [],
    tasks: [],
  };
  const { node, stop } = await draw(<CompanyDetail />, "co1");
  const text = node.textContent ?? "";
  expect(text).toContain("Kestrel Media");
  expect(text).toContain("Publishing · 10 people · Portland, US");
  expect(text).toContain("Prints catalogues.");
  expect(text).toContain("Phone: +1 555 0100");
  expect(text).toContain("Web: https://kestrel.test");
  expect(text).toContain("Address: 1 Quay Street");
  expect(text).toContain("Marion ColeOperations");
  expect(text).toContain("2 open · $5,000.00 in flight");
  expect(text).toContain("won · $9,000.00");
  expect(text).toContain("Nothing outstanding for this company.");
  // Its people's history, asked for by company.
  expect(calls.some((c) => c.url === "/api/crm/history?companyId=co1")).toBe(
    true,
  );
  stop();
});

test("a company with nothing recorded says so in each place", async () => {
  related = {
    company: company({
      sector: null,
      size: null,
      city: null,
      country: null,
      description: null,
      phone: null,
      website: null,
      address: null,
    }),
    contacts: [],
    deals: [],
    notes: [],
    tasks: [],
  };
  const { node, stop } = await draw(<CompanyDetail />, "co1");
  const text = node.textContent ?? "";
  expect(text).toContain("No details recorded");
  expect(text).toContain("Nobody recorded at this company yet.");
  expect(text).toContain("Nothing in the pipeline.");
  expect(text).not.toContain("Phone:");
  stop();
});

test("with no company chosen the detail says so", async () => {
  const { node, stop } = await draw(<CompanyDetail />);
  expect(node.textContent).toContain("No company selected");
  stop();
});

test("edit opens the company form with its name in it", async () => {
  related = {
    company: company(),
    contacts: [],
    deals: [],
    notes: [],
    tasks: [],
  };
  const { node, stop } = await draw(<CompanyDetail />, "co1");
  act(() => button(node, "Edit")?.click());
  await settle();
  const values = [...node.querySelectorAll<HTMLInputElement>("input")].map(
    (i) => i.value,
  );
  expect(values).toContain("Kestrel Media");
  stop();
});
