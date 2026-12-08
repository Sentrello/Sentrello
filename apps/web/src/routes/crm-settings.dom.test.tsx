import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { setGrants, setLoadedModules } from "../lib/api";
import { NavigationProvider } from "../lib/navigation";
import { type } from "../lib/typing";
import { CrmSettings } from "./crm-settings";

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * How a business shapes its CRM: the pipeline, task types, what counts as
 * won, statuses, tags, captured email and webhooks.
 *
 * Everything above the tags is edited locally and saved together, so the
 * tests read the one body that Save sends — and that Discard really does
 * throw every edit away, custom fields included.
 */
const settings = {
  dealStages: [
    { id: "lead", label: "Lead" },
    { id: "quoted", label: "Quoted" },
    { id: "won", label: "Won" },
  ],
  taskTypes: ["call", "email"],
  contactStatuses: [
    { id: "cold", label: "Cold", color: "#3366cc" },
    { id: "hot", label: "Hot", color: "#cc3333" },
  ],
  dealCategories: ["Maintenance"],
  companySectors: ["Construction"],
  wonStages: ["won"],
  lostStages: [],
  customFields: [
    { id: "f1", label: "Gate code", type: "text", appliesTo: "contact" },
  ],
  usingDefaults: true,
};

let tags: unknown[] = [];
let inbound: unknown = { enabled: false, address: null, webhookUrl: null };
let webhooks: unknown[] = [];
let calls: { url: string; method: string; body?: string }[] = [];

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    let body: unknown = {};
    if (url === "/api/crm/settings") {
      body =
        method === "PUT"
          ? {
              ...settings,
              ...JSON.parse(String(init?.body)),
              usingDefaults: false,
            }
          : settings;
    } else if (url === "/api/crm/custom-fields") {
      body = JSON.parse(String(init?.body));
    } else if (url === "/api/tags" && method === "GET") body = { tags };
    else if (url === "/api/crm/inbound" && method === "GET") body = inbound;
    else if (url === "/api/crm/webhooks" && method === "GET")
      body = { webhooks };
    else if (url === "/api/crm/webhooks" && method === "POST")
      body = {
        webhook: { id: "w9", url: "x", entities: [], createdAt: "" },
        secret: "whsec_shown_once",
      };
    else if (url.endsWith("/deliveries"))
      body = {
        deliveries: [
          {
            id: "d1",
            event: "contact.updated",
            status: "failed",
            attempts: 3,
            lastStatus: 500,
            lastError: "Server error",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        counts: { delivered: 4, pending: 1, abandoned: 2 },
      };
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
  setLoadedModules([]);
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
          initial={{ moduleId: "settings", title: "CRM settings" }}
        >
          <CrmSettings />
        </NavigationProvider>
      </QueryClientProvider>,
    );
  });
  // Three cards load on their own queries; the second wait is for the ones
  // that only start once the settings have drawn the page.
  await settle();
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

function labelled<T extends Element = HTMLInputElement>(
  node: ParentNode,
  label: string,
): T {
  const found = node.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`nothing labelled ${label}`);
  return found;
}

async function press(el: HTMLElement | undefined) {
  if (!el) throw new Error("nothing to press");
  await act(async () => el.click());
  await settle();
}

test("the pipeline is edited locally and saved as one body", async () => {
  const { node, stop } = await draw();
  expect(node.textContent).toContain("using the defaults");
  expect(button(node, "Save changes")).toBeUndefined();

  type(labelled(node, "Stage 2 name"), "Priced");
  await press(labelled(node, "Move Priced earlier"));
  // Quoted, now Priced, is first. Lead is ticked as a lost stage.
  act(() => labelled<HTMLInputElement>(node, "Lead counts as lost").click());
  // Removing the won stage takes it out of the won list too.
  await press(labelled(node, "Remove the Won stage"));
  await press(labelled(node, "Remove Maintenance from deal categories"));
  await press(labelled(node, "Add to company sectors"));
  await press(button(node, "Save changes"));

  const sent = calls.find(
    (c) => c.url === "/api/crm/settings" && c.method === "PUT",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    dealStages: [
      { id: "quoted", label: "Priced" },
      { id: "lead", label: "Lead" },
    ],
    taskTypes: ["call", "email"],
    contactStatuses: settings.contactStatuses,
    dealCategories: [],
    companySectors: ["Construction", "Construction"],
    wonStages: [],
    lostStages: ["lead"],
  });
  // Custom fields were not touched, so they were not written.
  expect(calls.some((c) => c.url === "/api/crm/custom-fields")).toBe(false);
  expect(button(node, "Save changes")).toBeUndefined();
  stop();
});

test("a task type keeps its box while it is renamed", async () => {
  const { node, stop } = await draw();
  const box = labelled(node, "Task type 1");
  type(box, "phone call");
  // Keyed by its own text, the row was a new row after every keystroke:
  // the box being typed in was thrown away and focus went with it.
  expect(box.isConnected).toBe(true);
  expect(labelled(node, "Task type 1").value).toBe("phone call");
  await press(labelled(node, "Add a task type"));
  await press(labelled(node, "Add a task type"));
  await press(button(node, "Save changes"));
  const sent = calls.find(
    (c) => c.url === "/api/crm/settings" && c.method === "PUT",
  );
  expect(JSON.parse(sent?.body ?? "{}").taskTypes).toEqual([
    "phone call",
    "email",
    "visit",
    "visit",
  ]);
  stop();
});

test("statuses can be renamed, added and removed", async () => {
  const { node, stop } = await draw();
  type(labelled(node, "Name for Hot"), "Burning");
  await press(labelled(node, "Remove the Cold status"));
  await press(button(node, "Add a status"));
  await press(button(node, "Save changes"));
  const sent = calls.find(
    (c) => c.url === "/api/crm/settings" && c.method === "PUT",
  );
  expect(JSON.parse(sent?.body ?? "{}").contactStatuses).toEqual([
    { id: "hot", label: "Burning", color: "#cc3333" },
    { id: "", label: "New status", color: "#94a3b8" },
  ]);
  stop();
});

test("discard throws away every edit, custom fields included", async () => {
  setLoadedModules(["pro-core"]);
  const { node, stop } = await draw();
  type(labelled(node, "Field name"), "Alarm code");
  type(labelled(node, "Stage 1 name"), "Enquiry");
  await press(button(node, "Discard"));

  expect(button(node, "Save changes")).toBeUndefined();
  expect(labelled(node, "Stage 1 name").value).toBe("Lead");
  expect(labelled(node, "Field name").value).toBe("Gate code");
  stop();
});

test("custom field edits are written before the settings", async () => {
  setLoadedModules(["pro-core"]);
  const { node, stop } = await draw();
  type(labelled(node, "Field name"), "Alarm code");
  await press(button(node, "Save changes"));
  const written = calls.filter((c) => c.method === "PUT").map((c) => c.url);
  expect(written).toEqual(["/api/crm/custom-fields", "/api/crm/settings"]);
  expect(
    JSON.parse(
      calls.find((c) => c.url === "/api/crm/custom-fields")?.body ?? "{}",
    ).customFields[0].label,
  ).toBe("Alarm code");
  stop();
});

test("without the editor, existing custom fields are still listed", async () => {
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Gate code — text, on contacts");
  expect(node.textContent).toContain("still in use and still readable");
  stop();
});

test("tags can be added, recoloured and deleted", async () => {
  tags = [{ id: "t1", name: "Wholesale", color: "#225588" }];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("Wholesale");

  type(
    node.querySelector<HTMLInputElement>(
      'input[placeholder="Repeat customer"]',
    ) as HTMLInputElement,
    "  Repeat  ",
  );
  await press(labelled(node, "Add a tag"));
  const added = calls.find((c) => c.url === "/api/tags" && c.method === "POST");
  expect(JSON.parse(added?.body ?? "{}").name).toBe("Repeat");

  const swatch = [
    ...node.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
  ].find((b) => b.getAttribute("aria-pressed") === "false");
  await press(swatch);
  expect(
    calls.some((c) => c.url === "/api/tags/t1" && c.method === "PATCH"),
  ).toBe(true);

  await press(labelled(node, "Delete the Wholesale tag"));
  await press(button(document.body, "Delete it"));
  expect(calls).toContainEqual({
    url: "/api/crm/tags/t1",
    method: "DELETE",
    body: undefined,
  });
  tags = [];
  stop();
});

test("no tags says so", async () => {
  tags = [];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("No tags yet.");
  stop();
});

test("email capture turns on with the typed address, and shows its URL once on", async () => {
  inbound = { enabled: false, address: null, webhookUrl: null };
  const first = await draw();
  type(
    first.node.querySelector<HTMLInputElement>(
      'input[placeholder="crm@yourbusiness.com"]',
    ) as HTMLInputElement,
    "crm@harbour.example",
  );
  await press(button(first.node, "Turn it on"));
  expect(
    JSON.parse(
      calls.find((c) => c.url === "/api/crm/inbound" && c.method === "POST")
        ?.body ?? "{}",
    ),
  ).toEqual({ address: "crm@harbour.example" });
  first.stop();

  inbound = {
    enabled: true,
    address: "crm@harbour.example",
    webhookUrl: "https://crm.example.test/inbound/secret",
  };
  const second = await draw();
  expect(
    labelled(second.node, "The address to point your provider at").value,
  ).toBe("https://crm.example.test/inbound/secret");
  expect(button(second.node, "Rotate the URL")).toBeDefined();
  await press(button(second.node, "Turn it off"));
  expect(
    calls.some((c) => c.url === "/api/crm/inbound" && c.method === "DELETE"),
  ).toBe(true);
  second.stop();
  inbound = { enabled: false, address: null, webhookUrl: null };
});

test("a webhook is added with its events, and its secret shown once", async () => {
  webhooks = [];
  const { node, stop } = await draw();
  type(
    node.querySelector<HTMLInputElement>(
      'input[placeholder="https://example.com/hooks/sentrello"]',
    ) as HTMLInputElement,
    "https://hooks.example.test/crm",
  );
  // Deals off.
  const boxes = [
    ...node.querySelectorAll<HTMLInputElement>('form input[type="checkbox"]'),
  ];
  act(() => boxes[2]?.click());
  await press(button(node, "Add webhook"));
  expect(
    JSON.parse(
      calls.find((c) => c.url === "/api/crm/webhooks" && c.method === "POST")
        ?.body ?? "{}",
    ),
  ).toEqual({
    url: "https://hooks.example.test/crm",
    entities: ["contact", "company"],
    allowInsecure: false,
  });
  expect(node.textContent).toContain("whsec_shown_once");
  await press(button(node, "I have stored it"));
  expect(node.textContent).not.toContain("whsec_shown_once");
  stop();
});

test("a webhook's deliveries open beneath it, and it can be removed", async () => {
  webhooks = [
    {
      id: "w1",
      url: "https://hooks.example.test/crm",
      entities: ["contact", "deal"],
      createdAt: "2026-11-01T00:00:00.000Z",
    },
  ];
  const { node, stop } = await draw();
  expect(node.textContent).toContain("contact, deal");
  await press(labelled(node, "Deliveries to https://hooks.example.test/crm"));
  expect(node.textContent).toContain("4 delivered · 1 pending · 2 abandoned");
  expect(node.textContent).toContain("failed (500), 3 attempts");
  expect(node.textContent).toContain("Server error");

  await press(
    labelled(node, "Remove the webhook to https://hooks.example.test/crm"),
  );
  await press(button(document.body, "Remove it"));
  expect(calls).toContainEqual({
    url: "/api/crm/webhooks/w1",
    method: "DELETE",
    body: undefined,
  });
  webhooks = [];
  stop();
});

/**
 * Somebody who cannot save is not invited to edit.
 *
 * A member of staff with the CRM and without settings could rename stages
 * and reorder the pipeline, and only the Save button, disabled, said that
 * none of it would be kept.
 */
test("without the settings grant the pipeline is read-only from the start", async () => {
  setGrants({ crm: ["read", "update"], settings: ["read"] }, [
    "crm",
    "settings",
  ]);
  try {
    const { node, stop } = await draw();
    const stage = labelled(node, "Stage 1 name");
    // The fieldset around it, which is what switches every box inside off.
    expect(stage.closest("fieldset")?.disabled).toBe(true);
    expect(node.textContent).toContain(
      "Your role can read these settings but not change them.",
    );
    stop();
  } finally {
    setGrants(undefined);
  }
});

/**
 * The screen and the server say the same thing about tags.
 *
 * Tags sit under the CRM's verbs, not the settings one: the seeded Staff
 * policy holds `crm: create, update` and no settings grant. The sentence at
 * the top said the whole screen was read-only while the tag box at the bottom
 * took a name and kept it.
 */
test("staff are told tags are theirs, and the box and button agree", async () => {
  setGrants({ crm: ["read", "create", "update"] }, ["crm", "settings"]);
  try {
    const { node, stop } = await draw();
    expect(node.textContent).toContain(
      "Tags are the exception: yours to add and recolour.",
    );
    const box = node.querySelector(
      'input[placeholder="Repeat customer"]',
    ) as HTMLInputElement;
    expect(box.disabled).toBe(false);
    await type(box, "Trade");
    const add = labelled(node, "Add a tag") as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    await press(add);
    expect(
      calls.some((c) => c.url === "/api/tags" && c.method === "POST"),
    ).toBe(true);
    stop();
  } finally {
    setGrants(undefined);
  }
});

test("without crm create the tag box is off, like its button", async () => {
  setGrants({ crm: ["read"] }, ["crm", "settings"]);
  try {
    const { node, stop } = await draw();
    expect(node.textContent).not.toContain("Tags are the exception");
    const box = node.querySelector(
      'input[placeholder="Repeat customer"]',
    ) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect((labelled(node, "Add a tag") as HTMLButtonElement).disabled).toBe(
      true,
    );
    stop();
  } finally {
    setGrants(undefined);
  }
});
