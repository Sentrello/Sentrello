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
import { CrmDashboard } from "./crm-dashboard";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The CRM dashboard: what to do today, who is live, and whether the business
 * is winning work.
 *
 * Read back as figures and words, and the two doors on it that go somewhere —
 * the late deals and a hot contact — by where the address bar ends up.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const before = (ms: number) => new Date(Date.now() - ms).toISOString();

let answer: unknown = {};
let status = 200;
const calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  status = 200;
  calls.length = 0;
  window.history.replaceState({}, "", "/");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body as string,
    });
    const body = url.startsWith("/api/crm/dashboard") ? answer : {};
    return new Response(JSON.stringify(body), {
      status: url.startsWith("/api/crm/dashboard") ? status : 200,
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
        <NavigationProvider initial={{ moduleId: "crm", title: "CRM" }}>
          <CrmDashboard />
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

function button(node: ParentNode, text: string) {
  return [...node.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text),
  );
}

const busy = {
  hotContacts: [
    {
      id: "c1",
      name: "Marion Cole",
      email: "marion@example.test",
      companyId: null,
      lastActivityAt: before(2 * HOUR),
    },
    {
      id: "c2",
      name: "Ade Brook",
      email: null,
      companyId: null,
      lastActivityAt: before(DAY + HOUR),
    },
    {
      id: "c3",
      name: "Sol Reyes",
      email: "sol@example.test",
      companyId: null,
      lastActivityAt: before(21 * DAY),
    },
  ],
  dealOutcomes: [
    {
      month: "2026-10",
      wonCount: 2,
      wonCents: 300_000,
      lostCount: 1,
      lostCents: 50_000,
    },
    {
      month: "2026-11",
      wonCount: 1,
      wonCents: 100_000,
      lostCount: 0,
      lostCents: 0,
    },
  ],
  upcoming: {
    horizonDays: 30,
    totalCents: 0,
    overdue: { count: 2, totalCents: 75_000 },
  },
  latestActivity: [
    {
      id: "a1",
      type: "call",
      body: "Wants the spring catalogue.",
      occurredAt: before(5 * 60_000),
      contactId: "c1",
    },
    {
      id: "a2",
      type: "note",
      body: null,
      occurredAt: before(1000),
      contactId: null,
    },
  ],
  tasks: [
    {
      id: "t1",
      title: "Send the price list",
      type: "email",
      dueAt: before(DAY),
      contactId: "c1",
      overdue: true,
    },
  ],
  goingCold: 4,
};

test("won and lost add up, and who is live is ranked with how long ago", async () => {
  answer = busy;
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Won · $4,000.00");
  expect(text).toContain("Lost · $500.00");
  expect(text).toContain("2 deals past the date they were meant to close");
  expect(text).toContain("$750.00");
  expect(text).toContain("Marion Cole");
  expect(text).toContain("2 hours ago");
  expect(text).toContain("yesterday");
  expect(text).toContain("3 weeks ago");
  expect(text).toContain("no email");
  expect(text).toContain("4 going quiet");
  expect(text).toContain("Wants the spring catalogue.");
  expect(text).toContain("5 minutes ago");
  expect(text).toContain("just now");
  expect(text).toContain("Send the price list");
  stop();
});

test("the late deals open the board narrowed to them", async () => {
  answer = busy;
  const { node, stop } = await draw();
  act(() => button(node, "past the date")?.click());
  expect(window.location.pathname).toBe("/deals");
  stop();
});

test("a hot contact opens their record", async () => {
  answer = busy;
  const { node, stop } = await draw();
  act(() => button(node, "Marion Cole")?.click());
  expect(window.location.pathname).toBe("/contacts/c1");
  stop();
});

test("a new CRM says where each panel fills from", async () => {
  answer = {
    hotContacts: [],
    dealOutcomes: [],
    upcoming: {
      horizonDays: 30,
      totalCents: 0,
      overdue: { count: 1, totalCents: 100 },
    },
    latestActivity: [],
    tasks: [],
    goingCold: 0,
  };
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Nothing due.");
  expect(text).toContain("Nothing logged yet.");
  expect(text).toContain("No calls, emails or notes recorded yet.");
  expect(text).toContain("1 deal past the date");
  expect(text).not.toContain("going quiet");
  stop();
});

test("a dashboard the server refuses says why", async () => {
  answer = { error: "Your role does not include the CRM." };
  status = 403;
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Your role does not include the CRM.");
  stop();
});
