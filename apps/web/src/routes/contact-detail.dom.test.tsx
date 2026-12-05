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
import { ContactDetail } from "./contact-detail";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * One contact, and everything the business knows about them.
 *
 * Nothing loaded this screen in a test. It is where a second person on an
 * account learns who said what, so the notes, the history a person typed and
 * the portal link — the one that is a credential — are each read back here
 * from what is drawn and what is sent.
 */
const contact = {
  id: "c1",
  name: "Marion Cole",
  firstName: "Marion",
  lastName: "Cole",
  kind: "person",
  title: "Operations",
  status: "hot",
  background: "Met at the harbour fair.",
  avatarPath: null,
  email: "marion@example.test",
  emails: [
    { label: "work", value: "m.cole@kestrel.test" },
    // The same as the main one, so it must not be listed twice.
    { label: "home", value: "marion@example.test" },
  ],
  phone: null,
  phones: [],
  customValues: {},
};

function related(over: Record<string, unknown> = {}) {
  return {
    contact,
    company: { id: "co1", name: "Kestrel Media" },
    deals: [
      {
        id: "d1",
        name: "Spring catalogue",
        stage: "proposal",
        amountCents: 450_000,
        expectedCloseOn: "2027-03-01",
      },
    ],
    notes: [
      {
        id: "n1",
        text: "Prefers email.",
        createdAt: "2026-11-01T10:00:00.000Z",
        authorName: "Dana Reyes",
        attachments: [{ name: "brief.pdf", path: "x/brief.pdf", size: 4096 }],
      },
    ],
    tasks: [],
    tags: [],
    ...over,
  };
}

let served = related();
let history: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  served = related();
  history = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const path = url.split("?")[0] ?? "";
    let body: unknown = {};
    let status = 200;
    if (path === "/api/contacts/c1/related") {
      body = served;
    } else if (path === "/api/crm/history") {
      body = { history };
    } else if (path === "/api/tags") {
      body = { tags: [] };
    } else if (path === "/api/crm/settings") {
      // Unanswered, so the screen falls back to its built-in statuses.
      status = 404;
    } else if (path.endsWith("/portal-link")) {
      body = { url: "http://localhost/portal/abc" };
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

async function draw(recordId: string | null = "c1") {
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
            moduleId: "contacts",
            recordId: recordId ?? undefined,
            title: "Contact",
          }}
        >
          <ContactDetail />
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

test("the record says who they are, where, and how to reach them", async () => {
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Marion Cole");
  expect(text).toContain("Operations at Kestrel Media");
  expect(text).toContain("Background: Met at the harbour fair.");
  expect(text).toContain("marion@example.testmain");
  expect(text).toContain("m.cole@kestrel.testwork");
  // The duplicate of the main address is not listed a second time.
  expect(text.split("marion@example.test").length - 1).toBe(1);
  // No phone at all reads as none, not as a blank.
  expect(text).toContain("PhoneNone");
  expect(text).toContain("Spring catalogue");
  expect(text).toContain("proposal · $4,500.00 · closes Mar 1, 2027");
  expect(text).toContain("Prefers email.");
  expect(text).toContain("Dana Reyes");
  expect(text).toContain("brief.pdf4 KB");
  expect(text).toContain("Nothing yet. Notes, emails and finished tasks");
  stop();
});

test("with nothing written and no deals, both say so", async () => {
  served = related({ notes: [], deals: [], company: null });
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Nothing written down yet.");
  expect(node.textContent).toContain("Not on any deals.");
  expect(node.textContent).toContain("(0 open)");
  stop();
});

test("with no contact chosen it says so", async () => {
  const { node, stop } = await draw(null);
  expect(node.textContent).toContain("No contact selected");
  stop();
});

test("a note is added with the text typed, against this contact", async () => {
  const { node, stop } = await draw();
  const box = node.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder="What was said?"]',
  );
  if (!box) throw new Error("no note box");
  expect(button(node, "Add note")?.disabled).toBe(true);
  type(box, "Called back, wants a quote");
  await act(async () => button(node, "Add note")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/notes" && c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    entityType: "contact",
    entityId: "c1",
    text: "Called back, wants a quote",
  });
  stop();
});

test("a note is corrected in place and the correction is what is sent", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Correct")?.click());
  const box = node.querySelector<HTMLTextAreaElement>(
    '[aria-label="Correct this note"]',
  );
  if (!box) throw new Error("no correction box");
  expect(box.value).toBe("Prefers email.");
  type(box, "Prefers a phone call.");
  await act(async () => button(node, "Save")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/notes/n1");
  expect(sent?.method).toBe("PATCH");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    text: "Prefers a phone call.",
  });
  stop();
});

test("deleting a note asks first, then deletes that note", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Delete")?.click());
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await act(async () => button(document.body, "Delete it")?.click());
  await settle();
  expect(calls).toContainEqual({
    url: "/api/notes/n1",
    method: "DELETE",
    body: undefined,
  });
  stop();
});

test("a call is logged with what it was and what happened", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Log a call")?.click());
  const kind = [...node.querySelectorAll("select")].find((s) =>
    s.textContent?.includes("A meeting"),
  );
  await act(async () => {
    if (!kind) return;
    kind.value = "meeting";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const said = node.querySelector<HTMLInputElement>(
    'input[placeholder="Rang about the quote; calling back Friday"]',
  );
  if (!said) throw new Error("no history box");
  type(said, "Walked the site");
  await act(async () => button(node, "Save it")?.click());
  await settle();
  const sent = calls.find(
    (c) => c.url === "/api/activities" && c.method === "POST",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    contactId: "c1",
    type: "meeting",
    body: "Walked the site",
  });
  stop();
});

test("an entry somebody typed can be corrected; one the platform wrote cannot", async () => {
  history = [
    {
      at: "2026-11-05T10:00:00.000Z",
      kind: "call",
      title: "Rang about the quote",
      detail: null,
      activityId: "a1",
    },
    {
      at: "2026-11-04T10:00:00.000Z",
      kind: "invoice",
      title: "Invoice INV-0042 sent",
      detail: "$324.00",
    },
  ];
  const { node, stop } = await draw();
  const text = node.textContent ?? "";
  expect(text).toContain("Rang about the quote");
  expect(text).toContain("Invoice INV-0042 sent");
  expect(text).toContain("· $324.00");

  // Two Correct buttons: the note's, and the typed entry's. Not the invoice's.
  const corrects = [...node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Correct",
  );
  expect(corrects).toHaveLength(2);
  act(() => corrects[1]?.click());
  const box = node.querySelector<HTMLInputElement>(
    '[aria-label="Correct this entry"]',
  );
  if (!box) throw new Error("no correction box");
  type(box, "Rang twice about the quote");
  await act(async () => button(node, "Save")?.click());
  await settle();
  const sent = calls.find((c) => c.url === "/api/activities/a1");
  expect(sent?.method).toBe("PATCH");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    body: "Rang twice about the quote",
  });
  stop();
});

test("copying the portal link says so; issuing a new one says the old stopped", async () => {
  const { node, stop } = await draw();
  await act(async () => button(node, "Copy the link")?.click());
  await settle();
  expect(node.textContent).toContain("Copied to the clipboard.");
  expect(calls.map((c) => c.url)).toContain("/api/contacts/c1/portal-link");

  act(() => button(node, "Issue a new one")?.click());
  await act(async () => {
    const dialog = document.body.querySelector('[role="dialog"], dialog');
    const confirm = [...(dialog ?? document.body).querySelectorAll("button")]
      .filter((b) => b.textContent?.trim() === "Issue a new one")
      .pop();
    confirm?.click();
  });
  await settle();
  expect(calls.map((c) => c.url)).toContain(
    "/api/contacts/c1/portal-link?rotate=1",
  );
  expect(node.textContent).toContain("Copied. The old link no longer works.");
  stop();
});

test("edit opens the form with the record in it", async () => {
  const { node, stop } = await draw();
  act(() => button(node, "Edit")?.click());
  await settle();
  const inputs = [...node.querySelectorAll<HTMLInputElement>("input")].map(
    (i) => i.value,
  );
  expect(inputs).toContain("Marion");
  stop();
});
