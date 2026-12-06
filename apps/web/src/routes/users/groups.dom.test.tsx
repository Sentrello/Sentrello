import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NavigationProvider } from "../../lib/navigation";
import { type } from "../../lib/typing";
import { Groups } from "./groups";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The list of groups: who is in each, what each carries, and the two writes
 * on it — making one, and deleting one after saying what that takes away.
 */
let groups: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    return new Response(JSON.stringify(method === "GET" ? { groups } : {}), {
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
          initial={{ moduleId: "user-groups", title: "Groups" }}
        >
          <Groups />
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

const member = (n: number) => ({
  userId: `u${n}`,
  name: `Person ${n}`,
  email: `p${n}@example.test`,
  addedByName: null,
  addedAt: null,
});

test("each group says how many are in it and what it carries", async () => {
  groups = [
    {
      id: "g1",
      name: "Sales",
      description: "Front of house",
      roles: ["sales"],
      members: [member(1), member(2)],
    },
    {
      id: "g2",
      name: "Solo",
      description: null,
      roles: [],
      members: [member(3)],
    },
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Sales");
  expect(text).toContain("Front of house");
  expect(text).toContain("2 people");
  expect(text).toContain("1 person");
  expect(text).toContain("nothing");
  stop();
});

test("no groups yet is said, not drawn as an empty table", async () => {
  groups = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No groups yet");
  expect(node.querySelector("table")).toBeNull();
  stop();
});

test("Create waits for a name, then sends it", async () => {
  groups = [];
  const { node, stop } = await draw();
  expect(button(node, "Create")?.disabled).toBe(true);

  const box = node.querySelector<HTMLInputElement>(
    'input[placeholder="The office"]',
  );
  if (!box) throw new Error("no name box");
  type(box, "Workshop");
  expect(button(node, "Create")?.disabled).toBe(false);
  await act(async () => button(node, "Create")?.click());
  await settle();

  const made = calls.find((c) => c.method === "POST");
  expect(made?.url).toBe("/api/users/groups");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({ name: "Workshop" });
  // Cleared for the next one.
  expect(box.value).toBe("");
  stop();
});

test("deleting a group says what it takes away before it does it", async () => {
  groups = [
    {
      id: "g1",
      name: "Sales",
      description: null,
      roles: ["sales"],
      members: [],
    },
  ];
  const { node, stop } = await draw();
  act(() => button(node, "Delete")?.click());
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  expect(document.body.textContent).toContain(
    "Nobody is removed from the business.",
  );

  await act(async () => button(document.body, "Delete it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/users/groups/g1",
    method: "DELETE",
    body: undefined,
  });
  stop();
});
