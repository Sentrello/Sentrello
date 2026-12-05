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
  type Routes,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-newsletter/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The newsletter module's screens: the lists people join, the people on
 * them, the campaigns written to them, and the settings that decide how a
 * send behaves.
 *
 * The module's own tests reach its routes. These read the screens back the
 * way a business does — who is confirmed and who is not, who a campaign
 * would reach before it goes — and what each button sends.
 */
let server = serve({});
afterEach(() => server.restore());

const list = {
  id: "l1",
  name: "Monthly news",
  description: "What changed this month",
  visibility: "public",
  optin: "double",
  tags: ["customers"],
  archived: false,
  createContact: true,
  askName: true,
  confirmed: 120,
  unconfirmed: 4,
  unsubscribed: 9,
};

const settings = {
  fromName: "Harbour Bakery",
  fromEmail: "news@harbour.test",
  businessAddress: "1 Quay Street",
  trackViews: true,
  trackClicks: true,
  identifyTracking: false,
  archiveEnabled: false,
  subscribePageEnabled: true,
  listUnsubscribeHeader: true,
  allowPreferences: true,
  allowBlocklisting: true,
  allowExport: true,
  allowWipe: true,
  recordOptinIp: false,
  domainBlocklist: [],
  domainAllowlist: [],
  notifyEmails: [],
  bounceProcessing: true,
  softBounceCount: 2,
  softBounceAction: "none",
  hardBounceCount: 1,
  hardBounceAction: "blocklist",
  complaintCount: 1,
  complaintAction: "blocklist",
  messageRate: 10,
  maxErrors: 100,
  vacuumEnabled: false,
  vacuumInterval: "1 week",
  batchSize: 1000,
  transactionalKeySet: false,
  bounceWebhookKeySet: false,
};

function campaign(over: Record<string, unknown>) {
  return {
    id: "k1",
    name: "March news",
    subject: "What is new in March",
    status: "draft",
    pausedReason: null,
    sent: 0,
    toSend: 0,
    views: 0,
    clicks: 0,
    createdAt: "2026-11-01T00:00:00.000Z",
    startedAt: null,
    sendAt: null,
    finishedAt: null,
    archive: false,
    archiveSlug: null,
    fromName: null,
    fromEmail: null,
    templateId: null,
    segmentId: null,
    bodyHtml: "<p>Hello</p>",
    lists: [{ id: "l1", name: "Monthly news" }],
    ...over,
  };
}

const common: Routes = {
  "/api/profile/columns": { columns: {} },
  "/api/newsletter/settings": { settings },
};

test("the overview counts lists, people and campaigns, and charts growth", async () => {
  server = serve({
    ...common,
    "/api/newsletter/dashboard": {
      subscribers: { total: 133, enabled: 130, blocklisted: 3, orphans: 7 },
      lists: { total: 2, public: 1, private: 1, single: 1, double: 1 },
      campaignCounts: {
        total: 5,
        draft: 1,
        scheduled: 1,
        running: 0,
        finished: 2,
        cancelled: 1,
        sent: 412,
      },
      campaigns: [],
      growth: [
        { month: "2026-01", total: 30 },
        { month: "2026-02", total: 12 },
      ],
      views: [{ day: "2026-11-30", total: 18 }],
      clicks: [],
    },
  });
  const screen = await draw("newsletter");
  const text = screen.text();
  expect(text).toContain("133Subscribers");
  expect(text).toContain("3 Blocklisted");
  expect(text).toContain("7 On no list");
  expect(text).toContain("412Messages sent");
  expect(text).toContain("Nothing in the last thirty days.");
  expect(text).toContain("New subscribers by month");
  // January carries its year; the months after it do not.
  expect(text).toContain("Jan 2026");
  expect(text).toContain("Feb");
  screen.stop();
});

test("a list shows its standing, and asking the unconfirmed again posts once", async () => {
  server = serve({
    ...common,
    "/api/newsletter/lists": { lists: [list], total: 1 },
    "POST /api/newsletter/lists/l1/confirmations": { sent: 4, remaining: 0 },
  });
  const screen = await draw("newsletter-lists");
  const text = screen.text();
  expect(text).toContain("Monthly news");
  expect(text).toContain("Double opt-in");
  expect(text).toContain("feeds the CRM");
  expect(text).toContain("Confirmed 120");
  expect(text).toContain("Unconfirmed 4");
  expect(text).toContain("Unsubscribed 9");
  // 120 confirmed and 4 waiting is 124 on the list.
  expect(text).toContain("124");

  await press("ask again", screen.node);
  await press("Send it again");
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/api/newsletter/lists/l1/confirmations",
    }),
  );
  expect(screen.text()).toContain("4 asked again.");
  screen.stop();
});

test("no lists says what a list is for", async () => {
  server = serve({
    ...common,
    "/api/newsletter/lists": { lists: [], total: 0 },
  });
  const screen = await draw("newsletter-lists");
  expect(screen.text()).toContain("No lists yet");
  screen.stop();
});

test("a new list sends its name, opt-in and tags", async () => {
  server = serve({
    ...common,
    "/api/newsletter/lists": { lists: [], total: 0 },
    "POST /api/newsletter/lists": {},
  });
  const screen = await draw("newsletter-lists");
  await press("+ New");
  expect(screen.text()).toContain("New list");
  type(field("Name"), "Wholesale");
  choose(field<HTMLSelectElement>("Opt-in"), "double");
  type(field("Tags"), "trade, b2b");
  await press("Save", screen.node);
  const sent = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Wholesale",
    visibility: "private",
    optin: "double",
    description: "",
    archived: false,
    createContact: false,
    askName: true,
    tags: ["trade", "b2b"],
  });
  screen.stop();
});

test("a subscriber shows every list and why they left; adding one posts to the list chosen", async () => {
  server = serve({
    ...common,
    "/api/newsletter/lists": { lists: [list], total: 1 },
    "/api/newsletter/subscribers": {
      subscribers: [
        {
          id: "p1",
          email: "ade@example.test",
          name: "Ade Brook",
          status: "enabled",
          unsubscribedReason: "Too many emails",
          attribs: {},
          createdAt: "2026-10-01T00:00:00.000Z",
          lists: [
            { listId: "l1", name: "Monthly news", status: "unconfirmed" },
          ],
        },
      ],
      total: 1,
    },
    "POST /api/newsletter/subscribers": {},
  });
  const screen = await draw("newsletter-subscribers");
  const text = screen.text();
  expect(text).toContain("Subscribers (1)");
  expect(text).toContain("ade@example.test");
  expect(text).toContain("unconfirmed");
  expect(text).toContain("“Too many emails”");

  await press("Add somebody");
  type(field("Email"), "sol@example.test");
  type(field("Name"), "Sol Reyes");
  await press("Add", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/newsletter/subscribers",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    email: "sol@example.test",
    name: "Sol Reyes",
    listIds: [],
  });
  screen.stop();
});

test("nobody subscribed says how people arrive", async () => {
  server = serve({
    ...common,
    "/api/newsletter/lists": { lists: [], total: 0 },
    "/api/newsletter/subscribers": { subscribers: [], total: 0 },
  });
  const screen = await draw("newsletter-subscribers");
  expect(screen.text()).toContain("Nobody yet");
  await press("Import");
  expect(button("Cancel")).toBeDefined();
  screen.stop();
});

test("a segment reads as its rules, and a new one counts before it saves", async () => {
  server = serve({
    ...common,
    "/api/newsletter/segments": {
      segments: [
        {
          id: "g1",
          name: "Locals",
          definition: {
            match: "all",
            rules: [{ field: "attribs.city", op: "equals", value: "Halifax" }],
          },
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      total: 1,
    },
    "/api/newsletter/segments/fields": {
      fields: [{ field: "email", label: "Email", kind: "text" }],
    },
    "POST /api/newsletter/segments/preview": { total: 1 },
    "POST /api/newsletter/segments": {},
  });
  const screen = await draw("newsletter-segments");
  expect(screen.text()).toContain("Locals");
  expect(screen.text()).toContain("city equals");
  expect(screen.text()).toContain("Halifax");

  await press("+ New");
  expect(screen.text()).toContain("Finish the rules");
  type(field("Name"), "Gmail");
  const value = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Value"]',
  );
  if (!value) throw new Error("no value box");
  type(value, "gmail.com");
  await settle();
  expect(screen.text()).toContain("This would reach 1 person right now.");
  await press("Save", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/newsletter/segments",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Gmail",
    definition: {
      match: "all",
      rules: [{ field: "email", op: "contains", value: "gmail.com" }],
    },
  });
  screen.stop();
});

test("campaigns offer what each status allows, and writing one opens it", async () => {
  server = serve({
    ...common,
    "/api/newsletter/campaigns": {
      campaigns: [
        campaign({}),
        campaign({
          id: "k2",
          name: "February news",
          status: "running",
          sent: 40,
          toSend: 120,
          startedAt: "2026-11-02T00:00:00.000Z",
        }),
        campaign({
          id: "k3",
          name: "January news",
          status: "finished",
          sent: 118,
          views: 64,
          clicks: 12,
        }),
      ],
      total: 3,
    },
    "POST /api/newsletter/campaigns/k1/send": {},
    "POST /api/newsletter/campaigns/k2/pause": {},
    "POST /api/newsletter/campaigns/k3/duplicate": {},
    "POST /api/newsletter/campaigns": { campaign: campaign({ id: "k9" }) },
  });
  const screen = await draw("newsletter-campaigns");
  const q = (label: string) =>
    screen.node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  expect(q("Start sending March news")).not.toBeNull();
  expect(q("Start sending February news")).toBeNull();
  expect(q("Pause February news")).not.toBeNull();
  expect(q("Cancel January news")).toBeNull();
  // Nothing that is going out can be deleted.
  expect(screen.text()).toContain("Views 64");

  await act(async () => q("Start sending March news")?.click());
  await act(async () => q("Pause February news")?.click());
  await act(async () => q("Copy January news")?.click());
  await settle();
  const posts = server.calls
    .filter((c) => c.method === "POST")
    .map((c) => c.path);
  expect(posts).toEqual([
    "/api/newsletter/campaigns/k1/send",
    "/api/newsletter/campaigns/k2/pause",
    "/api/newsletter/campaigns/k3/duplicate",
  ]);

  type(field("New campaign"), "April news");
  await press("Write it", screen.node);
  const made = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/newsletter/campaigns",
  );
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    name: "April news",
    subject: "April news",
  });
  screen.stop();
});

test("a refused send shows the server's reason on the row", async () => {
  server = serve({
    ...common,
    "/api/newsletter/campaigns": { campaigns: [campaign({})], total: 1 },
    "POST /api/newsletter/campaigns/k1/send": new Refusal(
      409,
      "Add a business address before sending.",
    ),
  });
  const screen = await draw("newsletter-campaigns");
  await act(async () =>
    screen.node
      .querySelector<HTMLButtonElement>(
        '[aria-label="Start sending March news"]',
      )
      ?.click(),
  );
  await settle();
  expect(screen.text()).toContain("Add a business address before sending.");
  screen.stop();
});

test("an opened draft says who it reaches and sends a test to one address", async () => {
  server = serve({
    ...common,
    "/api/newsletter/campaigns": { campaigns: [campaign({})], total: 1 },
    "/api/newsletter/lists": { lists: [list], total: 1 },
    "/api/newsletter/templates": { templates: [] },
    "/api/newsletter/segments": { segments: [], total: 0 },
    "/api/newsletter/campaigns/k1/audience": { total: 120 },
    "PATCH /api/newsletter/campaigns/k1": {},
    "POST /api/newsletter/campaigns/k1/test": {},
    "POST /api/newsletter/campaigns/k1/send": {},
  });
  const screen = await draw("newsletter-campaigns");
  await press("Open", screen.node);
  await settle();
  let text = screen.text();
  expect(text).toContain("Who gets it");
  expect(text).toContain("This would reach 120 people.");
  expect(text).toContain("(120)");

  type(field("Send one copy to"), "me@harbour.test");
  await press("Send a test", screen.node);
  const tested = server.calls.find((c) => c.path.endsWith("/test"));
  expect(JSON.parse(tested?.body ?? "{}")).toEqual({
    email: "me@harbour.test",
  });
  text = screen.text();
  expect(text).toContain("sent");

  // Untick the only list: the draft saves with no lists.
  const box = [...screen.node.querySelectorAll("label")]
    .find((l) => l.textContent?.startsWith("Monthly news"))
    ?.querySelector("input");
  await act(async () => box?.click());
  await settle();
  const saved = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(saved?.body ?? "{}")).toEqual({ listIds: [] });

  await press("Send it now", screen.node);
  const sent = server.calls.find((c) => c.path.endsWith("/send"));
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({});
  screen.stop();
});

test("a finished campaign cannot be changed and reports what happened", async () => {
  server = serve({
    ...common,
    "/api/newsletter/campaigns": {
      campaigns: [campaign({ status: "finished", sent: 118 })],
      total: 1,
    },
    "/api/newsletter/lists": { lists: [list], total: 1 },
    "/api/newsletter/templates": { templates: [] },
    "/api/newsletter/segments": { segments: [], total: 0 },
    "/api/newsletter/campaigns/k1/audience": { total: 120 },
    "/api/newsletter/campaigns/k1/stats": {
      counts: { total: 120, sent: 118, pending: 0, failed: 2, bounced: 1 },
      views: { total: 80, people: 64 },
      clicks: [{ url: "https://harbour.test/menu", total: 12 }],
      failures: ["mailbox full"],
    },
  });
  const screen = await draw("newsletter-campaigns");
  await press("Open", screen.node);
  await settle();
  const text = screen.text();
  expect(text).toContain(
    "This campaign has been sent, so it can no longer be changed.",
  );
  expect(text).toContain("What happened");
  expect(text).toContain("Links followed");
  expect(text).toContain("https://harbour.test/menu");
  expect(text).toContain("mailbox full");
  expect(text).not.toContain("Before it goes");
  screen.stop();
});

test("templates mark the default, which cannot be deleted", async () => {
  server = serve({
    ...common,
    "/api/newsletter/templates": {
      templates: [
        {
          id: "t1",
          name: "House style",
          kind: "campaign",
          body: '<html>{{ template "content" . }}</html>',
          subject: null,
          isDefault: true,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-02T00:00:00.000Z",
        },
        {
          id: "t2",
          name: "Plain letter",
          kind: "campaign",
          body: "<p></p>",
          subject: null,
          isDefault: false,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-02T00:00:00.000Z",
        },
      ],
    },
    "POST /api/newsletter/templates/t2/default": {},
    "POST /api/newsletter/templates/t2/copy": {},
  });
  const screen = await draw("newsletter-templates");
  expect(screen.text()).toContain("Templates (2)");
  expect(screen.text()).toContain("Default");
  const q = (label: string) =>
    screen.node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  expect(q("House style is already the default")?.disabled).toBe(true);
  await act(async () => q("Make Plain letter the default")?.click());
  await act(async () => q("Make a copy of Plain letter")?.click());
  await settle();
  expect(
    server.calls.filter((c) => c.method === "POST").map((c) => c.path),
  ).toEqual([
    "/api/newsletter/templates/t2/default",
    "/api/newsletter/templates/t2/copy",
  ]);
  screen.stop();
});

test("no templates says what one is", async () => {
  server = serve({ ...common, "/api/newsletter/templates": { templates: [] } });
  const screen = await draw("newsletter-templates");
  expect(screen.text()).toContain("No templates yet");
  screen.stop();
});

test("a public list's form gives the call to post and saves the sites allowed", async () => {
  server = serve({
    ...common,
    "/api/newsletter/forms": {
      lists: [
        {
          id: "l1",
          name: "Monthly news",
          optin: "double",
          createContact: false,
          askName: false,
          publicKey: "pk_123",
          allowedOrigins: ["harbour.test"],
        },
      ],
      subscriptionPage: "https://news.harbour.test/subscribe",
      baseUrl: "https://news.harbour.test",
    },
    "PATCH /api/newsletter/lists/l1": {},
  });
  const screen = await draw("newsletter-forms");
  expect(screen.text()).toContain("double opt-in · address only");
  await press("Get the code", screen.node);
  expect(screen.text()).toContain(
    "POST https://news.harbour.test/api/embed/newsletter/pk_123",
  );
  type(
    field("Sites allowed to show this form"),
    "harbour.test, shop.harbour.test",
  );
  await press("Save sites", screen.node);
  const sent = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    allowedOrigins: ["harbour.test", "shop.harbour.test"],
  });
  screen.stop();
});

test("with no public list, the forms screen says why there is no form", async () => {
  server = serve({
    ...common,
    "/api/newsletter/forms": {
      lists: [],
      subscriptionPage: "https://news.harbour.test/subscribe",
      baseUrl: "https://news.harbour.test",
    },
  });
  const screen = await draw("newsletter-forms");
  expect(screen.text()).toContain("No public lists yet");
  screen.stop();
});

test("analytics totals each series and asks again for one campaign", async () => {
  server = serve({
    ...common,
    "/api/newsletter/analytics": {
      campaigns: [{ id: "k1", name: "March news" }],
      views: [{ day: "2026-11-30", total: 18 }],
      clicks: [],
      bounces: [],
      totals: { views: 18, clicks: 0, bounces: 0 },
      identified: false,
    },
  });
  const screen = await draw("newsletter-analytics");
  const text = screen.text();
  expect(text).toContain("Views(18)");
  expect(text).toContain("The counts are non-unique");
  choose(field<HTMLSelectElement>("Campaign"), "k1");
  await settle();
  expect(
    server.calls.some(
      (c) => c.url === "/api/newsletter/analytics?days=30&ids=k1",
    ),
  ).toBe(true);
  screen.stop();
});

test("settings save the whole record with the one change in it", async () => {
  server = serve({ ...common, "PUT /api/newsletter/settings": {} });
  const screen = await draw("newsletter-settings");
  expect(screen.text()).toContain("Who it comes from");
  type(field("Name"), "Harbour Bakery & Café");
  await press("Save", screen.node);
  const sent = server.calls.find((c) => c.method === "PUT");
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    ...settings,
    fromName: "Harbour Bakery & Café",
  });
  screen.stop();
});

test("every settings tab draws on its own", async () => {
  server = serve({
    ...common,
    "/api/newsletter/smtp": { servers: [], canStoreSecrets: false },
    "/api/newsletter/maintenance": {
      orphans: 7,
      blocklisted: 3,
      unconfirmed: 4,
      views: 900,
      clicks: 80,
    },
    "/api/newsletter/bounces": { bounces: [], total: 0 },
  });
  for (const [id, words] of [
    ["general", "General"],
    ["performance", "Performance"],
    ["privacy", "Privacy"],
    ["smtp", "no key to seal secrets"],
    ["bounces", "Bounces"],
    ["maintenance", "Maintenance"],
    ["public", "Public pages"],
  ] as const) {
    const screen = await draw(`newsletter-settings-${id}`);
    expect(screen.text()).toContain(words);
    screen.stop();
  }
  expect(server.unserved).toEqual([]);
});
