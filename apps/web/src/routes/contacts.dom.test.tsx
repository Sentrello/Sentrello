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
import { Contacts } from "./contacts";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The contact list: who is in the book, what is known about them at a glance,
 * and the two things that act on several at once.
 *
 * The deleting half carries a sentence worth checking. A selection of forty
 * where five are refused is reported as "35 deleted" plus why the first was
 * kept — and that sentence was thrown as a plain Error, which the error note
 * draws as "Something went wrong", so nobody ever read it.
 */
function contact(over: Record<string, unknown>) {
  return {
    id: "c1",
    name: "Marion Cole",
    firstName: "Marion",
    lastName: "Cole",
    kind: "person",
    email: "marion@example.test",
    title: "Operations",
    companyName: "Kestrel Media",
    status: "hot",
    openTasks: 2,
    lastSeenAt: null,
    avatarPath: null,
    tags: [{ id: "t1", name: "Wholesale", color: "#225588" }],
    ...over,
  };
}

let rows: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];
/** Contact ids whose DELETE the server refuses, with its sentence. */
let keep: Record<string, string> = {};
/** A contact whose DELETE fails with a bare 500. */
let crash = "";

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  keep = {};
  crash = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (path === "/api/contacts" && method === "GET") {
      body = { contacts: rows, total: rows.length };
    } else if (path === "/api/tags") {
      body = { tags: [{ id: "t1", name: "Wholesale", color: "#225588" }] };
    } else if (path === "/api/crm/managers") {
      body = { managers: [] };
    } else if (path === "/api/crm/settings") {
      // Unanswered, so the screen falls back to its built-in statuses.
      status = 404;
    } else if (method === "DELETE") {
      const id = path.split("/").pop() ?? "";
      if (id === crash) {
        status = 500;
      } else if (keep[id]) {
        status = 409;
        body = { error: keep[id] };
      }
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
          initial={{ moduleId: "contacts", title: "Contacts" }}
        >
          <Contacts />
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

function tick(node: ParentNode, name: string) {
  act(() =>
    node
      .querySelector<HTMLInputElement>(`[aria-label="Select ${name}"]`)
      ?.click(),
  );
}

test("a contact's line says what they do, where, and what is open", async () => {
  rows = [contact({})];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Marion Cole");
  expect(text).toContain("Operations at Kestrel Media · 2 tasks");
  expect(text).toContain("Wholesale");
  stop();
});

test("an empty book says where contacts come from", async () => {
  rows = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No contacts yet");
  expect(node.textContent).toContain("fill in your forms");
  stop();
});

test("tagging the ticked contacts posts the tag to each of them", async () => {
  rows = [
    contact({ id: "a", name: "Ann Ash" }),
    contact({ id: "b", name: "Ben Birch" }),
  ];
  const { node, stop } = await draw();
  tick(node, "Ann Ash");
  tick(node, "Ben Birch");
  expect(node.textContent).toContain("2 selected");

  const select = node.querySelector<HTMLSelectElement>(
    '[aria-label="Add a tag to the selected contacts"]',
  );
  expect(select).not.toBeNull();
  await act(async () => {
    if (!select) return;
    select.value = "t1";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();

  const tagged = calls.filter((c) => c.method === "POST");
  expect(tagged.map((c) => c.url)).toEqual([
    "/api/contacts/a/tags",
    "/api/contacts/b/tags",
  ]);
  expect(JSON.parse(tagged[0]?.body ?? "{}")).toEqual({ tagId: "t1" });
  stop();
});

test("a delete with refusals says what went and why the rest stayed", async () => {
  rows = [
    contact({ id: "a", name: "Ann Ash" }),
    contact({ id: "b", name: "Ben Birch" }),
  ];
  keep = { b: "Ben Birch has 3 invoices." };
  const { node, stop } = await draw();
  tick(node, "Ann Ash");
  tick(node, "Ben Birch");

  act(() => button(node, "Delete")?.click());
  // Nothing goes on the first press.
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await act(async () => button(node, "Really delete 2")?.click());
  await settle();

  expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  expect(node.textContent).toContain("1 deleted. Ben Birch has 3 invoices.");
  stop();
});

test("a delete that crashes says it failed, not which request did", async () => {
  rows = [
    contact({ id: "a", name: "Ann Ash" }),
    contact({ id: "b", name: "Ben Birch" }),
  ];
  crash = "b";
  const { node, stop } = await draw();
  tick(node, "Ann Ash");
  tick(node, "Ben Birch");
  act(() => button(node, "Delete")?.click());
  await act(async () => button(node, "Really delete 2")?.click());
  await settle();
  expect(node.textContent).toContain("1 deleted. One could not be deleted.");
  expect(node.textContent).not.toContain("/api/contacts");
  stop();
});
