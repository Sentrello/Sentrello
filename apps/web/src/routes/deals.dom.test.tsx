import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import * as auth from "../lib/auth";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { Deals } from "./deals";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The pipeline board: a column per stage, the money in each, and the moves.
 *
 * Nothing loaded this screen in a test. What is "in play" leaves won and lost
 * deals out; a card's menu moves it to another stage or up and down its own
 * column; the filters reach the server and the export alike. Each is read
 * back from what is drawn and what is sent.
 */
function deal(over: Record<string, unknown>) {
  return {
    id: "d1",
    name: "Spring catalogue",
    stage: "proposal",
    amountCents: 450_000,
    category: "New business",
    expectedCloseOn: "2027-03-01",
    position: 0,
    companyId: "co1",
    companyName: "Kestrel Media",
    archivedAt: null,
    ...over,
  };
}

let rows: unknown[] = [];
let truncated = false;
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  truncated = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = new URL(url, "http://localhost").pathname;
    let body: unknown = {};
    let status = 200;
    if (path === "/api/deals" && method === "GET") {
      body = { deals: rows, truncated };
    } else if (path === "/api/tags") {
      body = { tags: [{ id: "t1", name: "Urgent", color: "#aa2222" }] };
    } else if (path === "/api/crm/managers") {
      body = {
        managers: [
          {
            userId: "me",
            name: "Me Myself",
            email: "me@example.test",
            image: null,
            roles: ["sales"],
          },
          {
            userId: "u2",
            name: null,
            email: "sam@example.test",
            image: null,
            roles: ["sales"],
          },
        ],
      };
    } else if (path === "/api/auth/get-session") {
      body = { user: { id: "me", email: "me@example.test" }, session: {} };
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
 * and any spy put back, so a failed assertion cannot leave a mounted root or
 * a stand-in session behind for every later file to trip over.
 */
const left: (() => void)[] = [];
afterEach(() => {
  for (const undo of left.splice(0)) undo();
  mock.restore();
  globalThis.fetch = realFetch;
});

async function settle() {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 30));
  });
}

async function draw() {
  // Where the title bar's actions go; the shell draws it, so the test does.
  const slot = document.createElement("div");
  slot.id = "page-actions";
  const node = document.createElement("div");
  document.body.append(slot, node);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(node);
  left.push(() => {
    act(() => root.unmount());
    client.clear();
    node.remove();
    slot.remove();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <NavigationProvider initial={{ moduleId: "deals", title: "Deals" }}>
          <Deals />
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
      slot.remove();
    },
  };
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

function choose(node: ParentNode, label: string, value: string) {
  const select = node.querySelector<HTMLSelectElement>(
    `[aria-label="${label}"]`,
  );
  if (!select) throw new Error(`no ${label}`);
  return act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function lastList() {
  return [...calls]
    .reverse()
    .find((c) => c.url.startsWith("/api/deals?") && c.method === "GET");
}

test("each column carries its deals and their sum; won deals are not in play", async () => {
  rows = [
    deal({ id: "a", name: "Spring catalogue", position: 0 }),
    deal({ id: "b", name: "Summer flyers", amountCents: 50_000, position: 1 }),
    deal({ id: "c", name: "Old brochure", stage: "won", amountCents: 900_000 }),
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("$5,000.00 in play across 3 deals");
  expect(text).toContain("Proposal2 · $5,000.00");
  expect(text).toContain("Won1 · $9,000.00");
  expect(text).toContain("$4,500.00 · New business · closes Mar 1, 2027");
  // An empty stage, on a board that has deals, says so.
  expect(text).toContain("Nothing here.");
  stop();
});

test("an empty board explains where the first deal goes", async () => {
  rows = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain(
    "Nothing on the board yet. A deal is a job you are hoping to win — the first one you add starts in Opportunity",
  );
  expect(node.textContent).not.toContain("Nothing here.");
  stop();
});

test("a board cut at a thousand says the totals count only what is shown", async () => {
  rows = [deal({})];
  truncated = true;
  const { node, stop } = await draw();
  expect(node.textContent).toContain("the first 1,000 only");
  stop();
});

test("a card's menu moves it to another stage, never to the one it is in", async () => {
  rows = [deal({ id: "a" })];
  const { node, stop } = await draw();
  act(() =>
    node
      .querySelector<HTMLButtonElement>(
        '[aria-label="More for Spring catalogue"]',
      )
      ?.click(),
  );
  const text = document.body.textContent ?? "";
  expect(text).toContain("Move to Won");
  expect(text).not.toContain("Move to Proposal");
  // Alone in its column, it cannot be moved up or down.
  expect(text).not.toContain("Move up");

  await act(async () => button(document.body, "Move to Won")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/deals/a/move");
  expect(sent?.method).toBe("PATCH");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({ stage: "won" });
  stop();
});

test("moving a card down swaps the two positions and nothing else", async () => {
  rows = [
    deal({ id: "a", name: "Alpha", position: 0 }),
    deal({ id: "b", name: "Bravo", position: 1 }),
    deal({ id: "c", name: "Charlie", position: 2 }),
  ];
  const { node, stop } = await draw();
  act(() =>
    node
      .querySelector<HTMLButtonElement>('[aria-label="More for Alpha"]')
      ?.click(),
  );
  await act(async () => button(document.body, "Move down")?.click());
  await settle();
  const moves = calls
    .filter((c) => c.method === "PATCH")
    .map((c) => [c.url, JSON.parse(c.body ?? "{}")]);
  expect(moves).toEqual([
    ["/api/deals/b/move", { position: 0 }],
    ["/api/deals/a/move", { position: 1 }],
  ]);
  stop();
});

test("a new deal is saved in cents, in the first stage", async () => {
  rows = [];
  const { node, stop } = await draw();
  act(() => button(document.body, "New deal")?.click());
  const boxes = [...node.querySelectorAll<HTMLInputElement>("input")].filter(
    (i) =>
      !["Search deals", "Minimum amount"].includes(
        i.getAttribute("aria-label") ?? "",
      ),
  );
  const [name, amount] = boxes;
  if (!name || !amount) throw new Error("no new-deal form");
  expect(button(node, "Save")?.disabled).toBe(true);
  type(name, "Winter menus");
  type(amount, "1200.50");
  await act(async () => button(node, "Save")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/deals" && c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Winter menus",
    amountCents: 120_050,
    stage: "opportunity",
  });
  stop();
});

test("the filters reach the server, and the minimum is sent in cents", async () => {
  rows = [deal({})];
  const { node, stop } = await draw();
  await choose(node, "Filter by category", "Maintenance");
  await choose(node, "Filter by tag", "t1");
  const minimum = node.querySelector<HTMLInputElement>(
    '[aria-label="Minimum amount"]',
  );
  if (!minimum) throw new Error("no minimum box");
  type(minimum, "5000");
  await settle();

  const asked = new URLSearchParams(lastList()?.url.split("?")[1]);
  expect(asked.get("category")).toBe("Maintenance");
  expect(asked.get("tagId")).toBe("t1");
  expect(asked.get("minAmountCents")).toBe("500000");
  expect(
    node
      .querySelector('a[href^="/api/deals/export.csv"]')
      ?.getAttribute("href"),
  ).toContain("minAmountCents=500000");

  // Clear takes every one of them off.
  await act(async () => button(node, "Clear")?.click());
  await settle();
  const cleared = new URLSearchParams(lastList()?.url.split("?")[1]);
  expect(cleared.get("category")).toBeNull();
  expect(cleared.get("minAmountCents")).toBeNull();
  stop();
});

test("the owner filter offers your own deals first, then everybody else's", async () => {
  rows = [deal({})];
  // The auth client captured `fetch` when it was imported, so the stub above
  // cannot answer it; the session is the one thing replaced.
  spyOn(auth, "useSession").mockImplementation((() => ({
    data: { user: { id: "me" } },
  })) as unknown as typeof auth.useSession);
  const { node, stop } = await draw();
  const owner = node.querySelector<HTMLSelectElement>(
    '[aria-label="Account manager"]',
  );
  const options = [...(owner?.options ?? [])].map((o) => o.textContent);
  expect(options).toEqual([
    "Everybody's deals",
    "Deals I manage",
    "sam@example.test",
  ]);
  await choose(node, "Account manager", "me");
  await settle();
  expect(
    new URLSearchParams(lastList()?.url.split("?")[1]).get("ownerId"),
  ).toBe("me");
  stop();
});

test("a filter that matches nothing says how to get the board back", async () => {
  rows = [];
  const { node, stop } = await draw();
  await choose(node, "Filter by category", "Other");
  await settle();
  expect(node.textContent).toContain("No deal matches that.");
  stop();
});
