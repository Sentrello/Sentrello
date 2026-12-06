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
import { DealDetail } from "./deal-detail";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * One deal: what it is worth, where it stands, and who is on it.
 *
 * Nothing loaded this screen in a test. Moving the stage, archiving, quoting
 * and editing all write from here, and the edit carries the timestamp it was
 * opened at so a second person's change is refused rather than overwritten —
 * each is read back from the body it sends.
 */
function related(over: Record<string, unknown> = {}) {
  const { deal, ...rest } = over as { deal?: object };
  return {
    deal: {
      id: "d1",
      name: "Spring catalogue",
      stage: "proposal",
      amountCents: 450_000,
      category: "New business",
      description: "Forty pages, two languages.",
      expectedCloseOn: "2027-03-01",
      archivedAt: null,
      updatedAt: "2026-11-30T09:00:00.000Z",
      customValues: {},
      ...deal,
    },
    company: { id: "co1", name: "Kestrel Media" },
    contacts: [{ id: "c1", name: "Marion Cole", title: "Operations" }],
    notes: [
      {
        id: "n1",
        text: "Sent the mock-ups.",
        createdAt: "2026-11-20T10:00:00.000Z",
        authorName: "Dana Reyes",
      },
    ],
    ...rest,
  };
}

let served = related();
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  served = related();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (path === "/api/deals/d1/related") {
      body = served;
    } else if (path === "/api/crm/settings") {
      // Unanswered, so the screen falls back to its built-in stages.
      status = 404;
    } else if (path === "/api/deals/d1/quote") {
      body = { quote: { id: "q1", number: "QUO-0001" } };
    } else if (path === "/api/deals/d1/move") {
      status = 409;
      body = { error: "Somebody moved it first." };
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

async function draw(recordId: string | null = "d1") {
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
          initial={{
            moduleId: "deals",
            recordId: recordId ?? undefined,
            title: "Deal",
          }}
        >
          <DealDetail />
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

test("the deal says what it is worth, when it closes and who is on it", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Spring catalogue");
  expect(text).toContain("New business · closes Mar 1, 2027");
  expect(text).toContain("$4,500.00");
  expect(text).toContain("Forty pages, two languages.");
  expect(text).toContain("Company: Kestrel Media");
  expect(text).toContain("Marion ColeOperations");
  expect(text).toContain("Sent the mock-ups.");
  expect(text).toContain("· Dana Reyes");
  expect(
    node.querySelector<HTMLSelectElement>('[aria-label="Stage"]')?.value,
  ).toBe("proposal");
  expect(text).not.toContain("Closed deals stay on the board");
  stop();
});

test("a bare deal says what it lacks rather than drawing blanks", async () => {
  served = related({
    deal: { category: null, expectedCloseOn: null, stage: "won" },
    company: null,
    contacts: [],
    notes: [],
  });
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("No category or close date");
  expect(text).toContain("Nobody attached to this deal.");
  expect(text).toContain("Nothing written down yet.");
  expect(text).toContain("Closed deals stay on the board as history.");
  stop();
});

test("with no deal chosen it says so", async () => {
  const { node, stop } = await draw(null);
  expect(node.textContent).toContain("No deal selected");
  stop();
});

test("moving the stage sends the new one, and a refusal is shown", async () => {
  const { node, stop } = await draw();
  const stage = node.querySelector<HTMLSelectElement>('[aria-label="Stage"]');
  await act(async () => {
    if (!stage) return;
    stage.value = "negotiation";
    stage.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  const sent = calls.find((c) => c.url === "/api/deals/d1/move");
  expect(sent?.method).toBe("PATCH");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({ stage: "negotiation" });
  expect(node.textContent).toContain("Somebody moved it first.");
  stop();
});

test("archiving stamps it; an archived deal is put back with null", async () => {
  const { node, stop } = await draw();
  await act(async () => button(node, "Archive")?.click());
  await settle();
  const archived = calls.find(
    (c) => c.url === "/api/deals/d1" && c.method === "PATCH",
  );
  expect(typeof JSON.parse(archived?.body ?? "{}").archivedAt).toBe("string");
  stop();

  served = related({ deal: { archivedAt: "2026-11-01T00:00:00.000Z" } });
  calls = [];
  const again = await draw();
  await act(async () => button(again.node, "Put it back")?.click());
  await settle();
  const back = calls.find(
    (c) => c.url === "/api/deals/d1" && c.method === "PATCH",
  );
  expect(JSON.parse(back?.body ?? "{}")).toEqual({ archivedAt: null });
  again.stop();
});

test("a quote is raised from the deal", async () => {
  const { node, stop } = await draw();
  await act(async () => button(node, "Create quote")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/deals/d1/quote",
    method: "POST",
    body: undefined,
  });
  stop();
});

test("a note is added against this deal", async () => {
  const { node, stop } = await draw();
  const box = node.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder="What happened on this deal?"]',
  );
  if (!box) throw new Error("no note box");
  type(box, "They want it by March.");
  await act(async () => button(node, "Add note")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/notes");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    entityType: "deal",
    entityId: "d1",
    text: "They want it by March.",
  });
  stop();
});

test("an edit sends the figures in cents and the timestamp it was opened at", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Edit")?.click());
  await settle();
  const inputs = [...node.querySelectorAll<HTMLInputElement>("input")];
  const name = inputs.find((i) => i.value === "Spring catalogue");
  const amount = inputs.find((i) => i.value === "4500");
  if (!name || !amount) throw new Error("no edit form");
  type(name, "Spring catalogue, revised");
  type(amount, "5250.5");
  // Marion is taken off the deal.
  act(() =>
    node
      .querySelector<HTMLButtonElement>(
        '[aria-label="Take Marion Cole off this deal"]',
      )
      ?.click(),
  );
  await act(async () => button(node, "Save")?.click());
  await settle();

  const sent = calls.find(
    (c) => c.url === "/api/deals/d1" && c.method === "PATCH",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    expectedUpdatedAt: "2026-11-30T09:00:00.000Z",
    name: "Spring catalogue, revised",
    amountCents: 525_050,
    category: "New business",
    description: "Forty pages, two languages.",
    expectedCloseOn: "2027-03-01",
    companyId: "co1",
    contactIds: [],
    customValues: {},
  });
  stop();
});

test("a deal with no name cannot be saved", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Edit")?.click());
  await settle();
  const name = [...node.querySelectorAll<HTMLInputElement>("input")].find(
    (i) => i.value === "Spring catalogue",
  );
  if (!name) throw new Error("no name box");
  type(name, "   ");
  expect(button(node, "Save")?.disabled).toBe(true);
  act(() => button(node, "Cancel")?.click());
  expect(node.textContent).toContain("Who is involved");
  stop();
});

test("deleting asks first, then deletes the deal", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Edit")?.click());
  await settle();
  act(() => button(node, "Delete")?.click());
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await act(async () => button(document.body, "Delete it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/deals/d1",
    method: "DELETE",
    body: undefined,
  });
  stop();
});
