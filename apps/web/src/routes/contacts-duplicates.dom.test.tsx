import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ContactDuplicates } from "./contacts-duplicates";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * Proposed duplicates, and which way round a merge goes.
 *
 * The record kept is the one whose button was pressed, and the other is folded
 * into it and deleted. Getting that backwards deletes the record somebody
 * meant to keep, so the body each button sends is read back here.
 */
let pairs: unknown[] = [];
let mergeRefused = false;
let calls: { url: string; method: string; body?: string }[] = [];
let changed = 0;

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  changed = 0;
  mergeRefused = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    if (mergeRefused && url.endsWith("/merge")) {
      return new Response(
        JSON.stringify({
          error: "Both records have open invoices in different currencies.",
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(method === "GET" ? { pairs } : {}), {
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
        <ContactDuplicates onChanged={() => changed++} />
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

const pair = {
  a: {
    id: "aaaaaaaa-1",
    name: "Marion Cole",
    email: "marion@example.test",
    phone: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  b: {
    id: "bbbbbbbb-2",
    name: null,
    email: "marion@example.test",
    phone: "+1 555 0100",
    createdAt: "2026-02-01T00:00:00.000Z",
  },
  reason: "Same email",
};

test("nothing proposed says what would be", async () => {
  pairs = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No likely duplicates");
  stop();
});

test("a pair is named, with the reason and what they share", async () => {
  pairs = [pair];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Marion Cole · Unnamed");
  expect(text).toContain("Same email — marion@example.test");
  // An unnamed record is offered by the start of its id.
  expect(button(node, "Keep Marion Cole")).toBeDefined();
  expect(button(node, "Keep bbbbbbbb")).toBeDefined();
  stop();
});

test("keeping one folds the other into it, not the other way round", async () => {
  pairs = [pair];
  const { node, stop } = await draw();
  act(() => button(node, "Keep bbbbbbbb")?.click());
  expect(document.body.textContent).toContain(
    '"Marion Cole" will be folded into "this record" and deleted.',
  );
  await act(async () =>
    button(document.body, "Merge into kept record")?.click(),
  );
  await settle();

  const merge = calls.find((c) => c.url.endsWith("/merge"));
  expect(merge?.url).toBe("/api/contacts/bbbbbbbb-2/merge");
  expect(JSON.parse(merge?.body ?? "{}")).toEqual({ mergedId: "aaaaaaaa-1" });
  expect(changed).toBe(1);
  stop();
});

test("a refused merge says why instead of looking like a missed click", async () => {
  pairs = [pair];
  mergeRefused = true;
  const { node, stop } = await draw();
  act(() => button(node, "Keep Marion Cole")?.click());
  await act(async () =>
    button(document.body, "Merge into Marion Cole")?.click(),
  );
  await settle();
  expect(node.textContent).toContain("open invoices in different currencies");
  expect(changed).toBe(0);
  stop();
});

test("not duplicates dismisses the pair by both ids", async () => {
  pairs = [pair];
  const { node, stop } = await draw();
  await act(async () =>
    node
      .querySelector<HTMLButtonElement>(
        '[aria-label="Not duplicates: Marion Cole and Unnamed"]',
      )
      ?.click(),
  );
  await settle();
  const dismissed = calls.find(
    (c) => c.url === "/api/contacts/duplicates/dismiss",
  );
  expect(JSON.parse(dismissed?.body ?? "{}")).toEqual({
    aId: "aaaaaaaa-1",
    bId: "bbbbbbbb-2",
  });
  stop();
});
