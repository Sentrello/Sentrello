import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useColumns, useListState } from "./list-ui";
import { GroupMenu, groupedSections, SavedViews } from "./saved-views";
import { type } from "./typing";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * A saved view is a list's search, sort, filters and hidden columns, kept
 * under a name. Choosing one has to put every one of those back, and choosing
 * "All" has to take every one of them away — a view that restores the sort
 * and forgets the filter shows somebody a list they did not ask for.
 */
let views: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    let body: unknown = {};
    if (url.startsWith("/api/views?")) body = { views };
    else if (url === "/api/views" && method === "POST") {
      body = {
        view: { id: "v-new", name: "Mine", resource: "invoices", view: {} },
      };
    } else if (url === "/api/profile/columns") body = { columns: {} };
    else if (url.startsWith("/api/profile/columns/")) {
      // What the route answers: every list's hidden columns, this one's new.
      body = { columns: { invoices: JSON.parse(String(init?.body)).hidden } };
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

/** The list's state, printed, so a test can read what a view did to it. */
function Harness() {
  const state = useListState({ sort: "issueDate", order: "desc" });
  const columns = useColumns("invoices", [
    { field: "number", label: "Number", fixed: true },
    { field: "customer", label: "Customer" },
    { field: "dueDate", label: "Due" },
  ]);
  return (
    <>
      <SavedViews
        resource="invoices"
        state={state}
        defaults={{ sort: "issueDate", order: "desc" }}
        columns={columns}
      />
      <GroupMenu
        state={state}
        fields={[{ field: "status", label: "Status" }]}
      />
      <output>
        {JSON.stringify({
          q: state.q,
          sort: state.sort,
          order: state.order,
          filters: state.filters,
          customer: columns.shown("customer"),
          dueDate: columns.shown("dueDate"),
        })}
      </output>
    </>
  );
}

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
        <Harness />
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
    read: () => JSON.parse(node.querySelector("output")?.textContent ?? "{}"),
    stop: () => {
      // Unmounted here, or React's scheduled work outlives the DOM that
      // afterAll removes and fails the run with "window is not defined".
      act(() => root.unmount());
      client.clear();
      node.remove();
    },
  };
}

function choose(node: ParentNode, label: string, value: string) {
  const select = node.querySelector<HTMLSelectElement>(
    `[aria-label="${label}"]`,
  );
  act(() => {
    if (!select) throw new Error(`no ${label}`);
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function button(node: ParentNode, label: string) {
  return [...node.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

const late = {
  id: "v1",
  name: "Late, by due date",
  resource: "invoices",
  view: {
    q: "bakery",
    sort: "dueDate",
    order: "asc",
    filters: { overdue: "1" },
    hidden: ["customer"],
  },
};

test("choosing a view puts back its search, sort, filters and columns", async () => {
  views = [late];
  const { node, read, stop } = await draw();
  expect(node.textContent).toContain("Late, by due date");

  choose(node, "Saved view", "v1");
  await settle();
  expect(read()).toEqual({
    q: "bakery",
    sort: "dueDate",
    order: "asc",
    filters: { overdue: "1" },
    customer: false,
    dueDate: true,
  });

  // And "All" takes all of it away again.
  choose(node, "Saved view", "");
  expect(read()).toMatchObject({
    q: "",
    sort: "issueDate",
    order: "desc",
    filters: {},
  });
  stop();
});

test("saving a view sends the list as it stands, under the name given", async () => {
  views = [];
  const { node, stop } = await draw();
  choose(node, "Group by", "status");
  act(() => button(node, "Save view")?.click());
  expect(button(node, "Save")?.disabled).toBe(true);

  const box = node.querySelector<HTMLInputElement>('[aria-label="View name"]');
  if (!box) throw new Error("no name box");
  type(box, "By status");
  await act(async () => {
    node
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();

  const made = calls.find((c) => c.url === "/api/views" && c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    resource: "invoices",
    name: "By status",
    view: {
      q: "",
      sort: "issueDate",
      order: "desc",
      filters: { groupBy: "status" },
      hidden: [],
    },
  });
  // The form closes once it is saved.
  expect(node.querySelector('[aria-label="View name"]')).toBeNull();
  stop();
});

test("a chosen view can be updated in place or deleted after asking", async () => {
  views = [late];
  const { node, stop } = await draw();
  choose(node, "Saved view", "v1");
  await act(async () => button(node, "Update")?.click());
  await settle();
  const patched = calls.find((c) => c.method === "PATCH");
  expect(patched?.url).toBe("/api/views/v1");
  expect(JSON.parse(patched?.body ?? "{}").view.filters).toEqual({
    overdue: "1",
  });

  act(() => button(node, "Delete")?.click());
  expect(document.body.textContent).toContain(
    '"Late, by due date" will be gone. The invoices it shows are untouched.',
  );
  await act(async () => button(document.body, "Delete the view")?.click());
  await settle();
  expect(
    calls.some((c) => c.method === "DELETE" && c.url === "/api/views/v1"),
  ).toBe(true);
  stop();
});

test("rows are sectioned by the server's groups, in the server's order", () => {
  const rows = [
    { id: 1, status: "won" },
    { id: 2, status: "open" },
    { id: 3, status: "won" },
  ];
  const sections = groupedSections(
    rows,
    [
      { value: "open", count: 1 },
      { value: "won", count: 2 },
      { value: "lost", count: 0 },
    ],
    "status",
  );
  expect(
    sections.map((s) => [s.group?.value, s.rows.map((r) => r.id)]),
  ).toEqual([
    ["open", [2]],
    ["won", [1, 3]],
  ]);
  // Not grouped, or groups that match nothing on this page: one plain list.
  expect(groupedSections(rows, undefined, "status")).toEqual([
    { group: null, rows },
  ]);
  expect(groupedSections(rows, [{ value: "x", count: 4 }], "status")).toEqual([
    { group: null, rows },
  ]);
});
