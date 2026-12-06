import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/pro-core/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The advanced CRM's screens: automations, formulas, the bin, every note,
 * and the mailbox.
 *
 * Two of them reported a refused save as the request line — "PUT
 * /api/crm/formulas failed" — because they printed the error's `message`
 * rather than the route's own sentence. Somebody restoring a contact the
 * server would not restore was told which URL had been asked, not why.
 */
let server = serve({});
afterEach(() => server.restore());

const workflow = {
  id: "w1",
  name: "Chase a won deal",
  status: "live",
  liveVersionId: "v1",
  webhookSecret: null,
  updatedAt: "2026-11-20T00:00:00.000Z",
};

const versions = [
  {
    id: "v2",
    version: 2,
    trigger: {
      kind: "record",
      entity: "deal",
      action: "updated",
      fields: ["stage"],
    },
    steps: [
      { kind: "create-task", name: "chase", settings: { title: "Chase it" } },
      {
        kind: "branch",
        name: "big",
        holds: [{ kind: "send-email", name: "thanks", settings: {} }],
        otherwise: [],
      },
    ],
    publishedAt: null,
  },
  {
    id: "v1",
    version: 1,
    trigger: { kind: "record", entity: "deal", action: "updated" },
    steps: [],
    publishedAt: "2026-11-01T00:00:00.000Z",
  },
];

const workflows = {
  "/api/workflows": { workflows: [workflow], total: 1 },
  "/api/workflows/settings/retention": {
    detailDays: 30,
    summaryDays: 365,
    defaults: { detailDays: 30, summaryDays: 365 },
    backlog: 4,
  },
  "/api/workflows/w1": { workflow, versions },
  "/api/workflows/w1/runs": {
    runs: [
      {
        id: "r1",
        status: "waiting",
        detail: "Waiting for Dana to approve",
        startedAt: "2026-11-21T00:00:00.000Z",
      },
    ],
    total: 1,
  },
  "/api/workflows/runs/r1": {
    run: {
      id: "r1",
      status: "waiting",
      detail: "Waiting for Dana to approve",
      startedAt: "2026-11-21T00:00:00.000Z",
    },
    steps: [
      {
        id: "s1",
        name: "ask",
        kind: "approval",
        status: "waiting",
        detail: null,
        output: null,
      },
    ],
  },
};

test("the automations list, and how long their logs are kept", async () => {
  server = serve(workflows);
  const screen = await draw("workflows");
  await settle();
  const text = screen.text();
  expect(text).toContain("Chase a won deal");
  expect(text).toContain("4 runs are past that and are still here.");
  expect(button("Start one", screen.node)?.disabled).toBe(true);

  type(field("Keep the detail for"), "14");
  await press("Save", screen.node);
  const put = server.calls.find((c) => c.method === "PUT");
  expect(put?.path).toBe("/api/workflows/settings/retention");
  expect(JSON.parse(put?.body ?? "{}")).toEqual({
    detailDays: 14,
    summaryDays: 365,
  });
  screen.stop();
});

test("no automations says what one is, and starting one names it", async () => {
  server = serve({
    ...workflows,
    "/api/workflows": { workflows: [], total: 0 },
    "POST /api/workflows": { workflow },
  });
  const screen = await draw("workflows");
  await settle();
  expect(screen.text()).toContain("No automations yet");
  type(field("What is it called?"), "Welcome a contact");
  await press("Start one", screen.node);
  const made = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toMatchObject({
    name: "Welcome a contact",
    trigger: { kind: "record", entity: "deal", action: "updated" },
    steps: [],
  });
  // It opens on the one it made.
  expect(screen.text()).toContain("When this happens");
  screen.stop();
});

test("an automation shows its draft, its versions and what it has done", async () => {
  server = serve(workflows);
  const screen = await draw("workflows");
  await press("Open", screen.node);
  const text = screen.text();
  expect(text).toContain("Version 1 is running.");
  expect(text).toContain("never — a draft");
  expect(text).toContain("If it holds");
  expect(text).toContain("Waiting for Dana to approve");
  expect(button("Publish changes", screen.node)).toBeDefined();

  // Adding a step, then saving, sends the draft with it.
  const add = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Add a step",
  );
  await press("Add a condition", screen.node);
  // The outer list's own button comes after the nested ones.
  await act(async () => add.at(-1)?.click());
  await press("Save draft", screen.node);
  const put = server.calls.find((c) => c.method === "PUT");
  expect(put?.path).toBe("/api/workflows/w1/draft");
  const body = JSON.parse(put?.body ?? "{}");
  expect(body.steps).toHaveLength(3);
  expect(body.trigger.when).toEqual([{ field: "", is: "changed-to" }]);

  await press("Pause it", screen.node);
  expect(server.calls.some((c) => c.path === "/api/workflows/w1/pause")).toBe(
    true,
  );
  await press("Publish this", screen.node);
  const back = server.calls.find((c) => c.path === "/api/workflows/w1/publish");
  expect(JSON.parse(back?.body ?? "{}")).toEqual({ versionId: "v2" });
  screen.stop();
});

test("a schedule and a webhook ask their own questions", async () => {
  server = serve(workflows);
  const screen = await draw("workflows");
  await press("Open", screen.node);
  choose(field<HTMLSelectElement>("What sets it off", screen.node), "schedule");
  expect(screen.text()).toContain("How often");
  choose(field<HTMLSelectElement>("How often", screen.node), "week");
  expect(screen.text()).toContain("Which day");
  choose(field<HTMLSelectElement>("What sets it off", screen.node), "webhook");
  expect(screen.text()).toContain("appears here once this is published");
  screen.stop();
});

test("a run waiting on a person can be approved from its steps", async () => {
  server = serve({ ...workflows, "POST /api/workflows/runs/r1/decision": {} });
  const screen = await draw("workflows");
  await press("Open", screen.node);
  await press("Steps", screen.node);
  expect(screen.text()).toContain("Ask a person first");
  await press("Approve and carry on", screen.node);
  const decided = server.calls.find((c) => c.path.endsWith("/decision"));
  expect(JSON.parse(decided?.body ?? "{}")).toEqual({ decision: "approved" });
  screen.stop();
});

test("running it on one record says how it finished", async () => {
  server = serve({
    ...workflows,
    "POST /api/workflows/w1/run": { status: "finished", detail: "1 task made" },
  });
  const screen = await draw("workflows");
  await press("Open", screen.node);
  type(field("Its id", screen.node), " d-42 ");
  await press("Run it", screen.node);
  const ran = server.calls.find((c) => c.path === "/api/workflows/w1/run");
  expect(JSON.parse(ran?.body ?? "{}")).toEqual({
    entity: "deal",
    recordId: "d-42",
  });
  expect(screen.text()).toContain("It finished as finished — 1 task made.");
  screen.stop();
});

const formulas = {
  "/api/crm/formulas": {
    formulas: [
      {
        id: "f1",
        subject: "deal",
        key: "weighted",
        label: "Weighted value",
        result: "money",
        expression: {
          op: "divide",
          left: {
            op: "multiply",
            left: { op: "field", name: "valueCents" },
            right: { op: "number", value: 30 },
          },
          right: { op: "number", value: 100 },
        },
      },
    ],
    available: {
      deal: {
        fields: [
          { name: "valueCents", label: "Value", kind: "money" },
          { name: "createdAt", label: "Created", kind: "date" },
        ],
        custom: [{ name: "floors", label: "Floors" }],
      },
    },
  },
  "/api/crm/formulas/values": {
    formulas: [{ key: "weighted", label: "Weighted value", result: "money" }],
    rows: [
      {
        id: "d1",
        name: "Roof survey",
        values: { weighted: { value: 27_000, kind: "money" } },
      },
      {
        id: "d2",
        name: "No value yet",
        values: {
          weighted: { value: null, kind: "money", reason: "no value" },
        },
      },
    ],
    showing: 50,
  },
};

test("a formula reads in words and is worked out against real deals", async () => {
  server = serve(formulas);
  const screen = await draw("crm-formulas");
  const text = screen.text();
  expect(text).toContain("((Value × 30) ÷ 100)");
  expect(text).toContain("Roof survey");
  expect(text).toContain("$270.00");
  expect(text).toContain("no value");
  screen.stop();
});

test("adding a formula with no name asks for one; a refusal says the server's reason", async () => {
  server = serve({
    ...formulas,
    "PUT /api/crm/formulas": new Refusal(
      422,
      "A formula cannot refer to itself.",
    ),
  });
  const screen = await draw("crm-formulas");
  await press("Add it", screen.node);
  expect(screen.text()).toContain("Give the formula a name first.");

  type(field("Called", screen.node), "Days open");
  choose(field<HTMLSelectElement>("Take", screen.node), "days:createdAt");
  choose(field<HTMLSelectElement>("Reads as", screen.node), "days");
  expect(screen.text()).toContain("Days open = days since created");
  await press("Add it", screen.node);
  const put = server.calls.find((c) => c.method === "PUT");
  const sent = JSON.parse(put?.body ?? "{}").formulas;
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({
    label: "Days open",
    result: "days",
    expression: { op: "daysSince", field: "createdAt" },
  });
  expect(screen.text()).toContain("A formula cannot refer to itself.");
  expect(screen.text()).not.toContain("failed");
  screen.stop();
});

test("the bin says how long each record has, and a refused restore says why", async () => {
  const soon = new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString();
  server = serve({
    "/api/crm/trash": {
      deleted: [
        {
          id: "t1",
          entity: "contact",
          entityId: "c1",
          label: "Marion Cole",
          state: "deleted",
          deletedAt: "2026-12-01T00:00:00.000Z",
          deletedBy: null,
          expiresAt: soon,
          restoredAt: null,
          purgedAt: null,
          purgedFor: null,
          canRestore: true,
        },
        {
          id: "t2",
          entity: "deal",
          entityId: "d1",
          label: null,
          state: "erased",
          deletedAt: "2026-10-01T00:00:00.000Z",
          deletedBy: null,
          expiresAt: "2026-10-31T00:00:00.000Z",
          restoredAt: null,
          purgedAt: "2026-10-02T00:00:00.000Z",
          purgedFor: "erasure",
          canRestore: false,
        },
      ],
      overdue: 2,
      windowDays: 30,
      total: 2,
    },
    "POST /api/crm/trash/t1/restore": new Refusal(
      409,
      "Another contact now has that email.",
    ),
  });
  const screen = await draw("crm-trash");
  const text = screen.text();
  expect(text).toContain("4 days left");
  expect(text).toContain("No longer named");
  expect(text).toContain("erased on request");
  expect(text).toContain("2 records are past the 30-day deletion date");

  await press("Restore", screen.node);
  await press("Yes, do it");
  expect(screen.text()).toContain("Another contact now has that email.");
  expect(screen.text()).not.toContain("failed");
  screen.stop();
});

test("an empty bin says what goes there", async () => {
  server = serve({
    "/api/crm/trash": { deleted: [], overdue: 0, windowDays: 30, total: 0 },
  });
  const screen = await draw("crm-trash");
  expect(screen.text()).toContain("Nothing has been deleted");
  screen.stop();
});

test("every note is drawn with its formatting and the record it is on", async () => {
  server = serve({
    "/api/crm/notes": {
      notes: [
        {
          id: "n1",
          entityType: "contact",
          entityId: "c1",
          entityName: "Marion Cole",
          opens: "contacts",
          createdAt: "2026-11-02T00:00:00.000Z",
          blocks: [
            {
              kind: "text",
              spans: [
                { text: "Wants " },
                { text: "two", bold: true },
                { text: " quotes", italic: true },
              ],
            },
            {
              kind: "bullets",
              items: [[{ text: "Roof", href: "https://example.test/roof" }]],
            },
            { kind: "numbers", items: [[{ text: "Call Monday" }]] },
          ],
        },
        {
          id: "n2",
          entityType: "deal",
          entityId: "d9",
          entityName: null,
          opens: null,
          createdAt: "2026-11-03T00:00:00.000Z",
          blocks: [],
        },
      ],
      total: 2,
    },
  });
  const screen = await draw("crm-notes");
  expect(screen.node.querySelector("strong")?.textContent).toBe("two");
  expect(screen.node.querySelector("em")?.textContent).toBe(" quotes");
  expect(screen.node.querySelector("a")?.getAttribute("href")).toBe(
    "https://example.test/roof",
  );
  expect(screen.node.querySelector("ol li")?.textContent).toBe("Call Monday");
  expect(screen.text()).toContain("a record that has gone");
  await press("Marion Cole", screen.node);
  expect(window.location.pathname).toBe("/contacts/c1");
  screen.stop();
});

test("no notes says where they are written", async () => {
  server = serve({ "/api/crm/notes": { notes: [], total: 0 } });
  const screen = await draw("crm-notes");
  expect(screen.text()).toContain("No notes match that");
  screen.stop();
});

const mailbox = {
  "/api/mailbox/recent": {
    contacts: [
      { id: "c1", name: "Marion Cole", at: "2026-11-02T00:00:00.000Z" },
    ],
  },
  "/api/mailbox/contacts/c1": {
    entries: [
      {
        id: "e1",
        kind: "mail",
        at: "2026-11-02T00:00:00.000Z",
        endsAt: null,
        direction: "out",
        address: "m@x.test",
        subject: "Your quote",
        withheld: false,
        mine: true,
        by: null,
        openUrl: "https://mail.example.test/1",
      },
      {
        id: "e2",
        kind: "mail",
        at: "2026-11-03T00:00:00.000Z",
        endsAt: null,
        direction: "in",
        address: "m@x.test",
        subject: null,
        withheld: true,
        mine: false,
        by: "Dana",
        openUrl: null,
      },
      {
        id: "e3",
        kind: "meeting",
        at: "2026-11-04T00:00:00.000Z",
        endsAt: null,
        direction: null,
        address: null,
        subject: null,
        withheld: false,
        mine: true,
        by: null,
        openUrl: null,
      },
    ],
  },
  "/api/mailbox/connections": {
    connections: [
      {
        id: "m1",
        provider: "microsoft",
        address: "me@biz.test",
        label: null,
        visibility: "metadata",
        enabled: true,
        status: "broken",
        lastError: "The consent was withdrawn.",
        lastErrorAt: null,
        lastSyncedAt: "2026-11-30T00:00:00.000Z",
      },
    ],
    available: ["google"],
  },
  "POST /api/mailbox/connections/m1/test": {
    ok: true,
    address: "me@biz.test",
    stored: 1,
    skipped: 4,
  },
  "POST /api/mailbox/connections/m1/sync": { stored: 3, skipped: 2 },
  "PATCH /api/mailbox/connections/m1": {},
  "/api/mailbox/apps": {
    apps: [
      {
        id: "a1",
        provider: "microsoft",
        mode: "live",
        clientId: "cid",
        tenant: "common",
        secretHint: "9f2a",
        enabled: true,
      },
    ],
    canStoreSecrets: false,
    redirectUris: {
      microsoft: "https://biz.test/api/mailbox/callback/microsoft",
      google: "https://biz.test/g",
    },
  },
  "PUT /api/mailbox/apps/google/test": {},
};

test("a conversation lists what was sent, received and met, and who can see it", async () => {
  server = serve(mailbox);
  const screen = await draw("mailbox");
  choose(field<HTMLSelectElement>("Who", screen.node), "c1");
  await new Promise((done) => setTimeout(done, 40));
  const screen2 = screen.text();
  expect(screen2).toContain("Sent: Your quote");
  expect(screen2).toContain("Received: subject not shared");
  expect(screen2).toContain("Dana");
  expect(screen2).toContain("Meeting: (no subject)");
  expect(screen2).toContain("Open it");
  screen.stop();
});

test("a mailbox can be tested, synced and narrowed, and a broken one says why", async () => {
  server = serve(mailbox);
  const screen = await draw("mailbox");
  await press("Your mailboxes", screen.node);
  expect(screen.text()).toContain("The consent was withdrawn.");
  expect(screen.text()).toContain("Connect Google Workspace");

  await press("Test it", screen.node);
  expect(screen.text()).toContain(
    "me@biz.test: 1 message and meetings match a customer, 4 matched nobody",
  );
  await press("Sync now", screen.node);
  expect(screen.text()).toContain("3 filed, 2 matched nobody.");
  choose(
    field<HTMLSelectElement>("What colleagues can see", screen.node),
    "subject",
  );
  await new Promise((done) => setTimeout(done, 40));
  await press("Stop syncing", screen.node);
  const patches = server.calls
    .filter((c) => c.method === "PATCH")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(patches).toEqual([{ visibility: "subject" }, { enabled: false }]);
  screen.stop();
});

test("set-up warns when secrets cannot be stored and saves a sandbox app off", async () => {
  server = serve(mailbox);
  const screen = await draw("mailbox");
  await press("Set-up", screen.node);
  const text = screen.text();
  expect(text).toContain("credentials cannot be stored");
  expect(text).toContain("Stored, ending 9f2a.");
  expect(text).toContain("https://biz.test/api/mailbox/callback/microsoft");

  const ids = [...screen.node.querySelectorAll("label")].filter(
    (l) => l.querySelector("span")?.textContent === "Sandbox client id",
  );
  const googleSandbox = ids[1]?.querySelector("input");
  if (!googleSandbox) throw new Error("no google sandbox box");
  type(googleSandbox, "g-client");
  const saves = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Save",
  );
  // Microsoft test, Microsoft live, Google test, Google live.
  saves[2]?.click();
  await new Promise((done) => setTimeout(done, 40));
  const put = server.calls.find((c) => c.method === "PUT");
  expect(put?.path).toBe("/api/mailbox/apps/google/test");
  expect(JSON.parse(put?.body ?? "{}")).toEqual({
    clientId: "g-client",
    clientSecret: "",
    tenant: "",
    enabled: false,
  });
  screen.stop();
});

test("a mailbox with nobody in it yet says what will appear", async () => {
  server = serve({ ...mailbox, "/api/mailbox/recent": { contacts: [] } });
  const screen = await draw("mailbox");
  expect(screen.text()).toContain("Nothing has come in yet");
  screen.stop();
});
