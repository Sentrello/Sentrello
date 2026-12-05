import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  draw,
  field,
  installRuntime,
  press,
  serve,
} from "./module-screen";

installRuntime();
await import("../modules/mod-links/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The links module's screens: the list of short links, the form that makes
 * one, what came of the clicks, and the domain they live on.
 *
 * Read back as a business reads them — which link is tracking sales, which
 * would be deleted rather than archived, what a new link sends — because the
 * module's own tests reach only its routes.
 */
let server = serve({});
afterEach(() => server.restore());

function link(over: Record<string, unknown>) {
  return {
    id: "l1",
    domainId: null,
    key: "spring",
    url: "https://example.test/spring-sale",
    folderId: null,
    comment: null,
    archivedAt: null,
    expiresAt: null,
    expiredUrl: null,
    indexable: false,
    hasPassword: false,
    cloak: false,
    iosUrl: null,
    androidUrl: null,
    geo: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmTerm: null,
    utmContent: null,
    externalId: null,
    previewTitle: null,
    previewDescription: null,
    previewImageUrl: null,
    testVariants: null,
    testStartedAt: null,
    testEndsAt: null,
    trackConversion: false,
    createdAt: "2026-11-01T00:00:00.000Z",
    clicks: 0,
    people: 0,
    tagIds: [],
    ...over,
  };
}

const domain = {
  id: "d1",
  host: "go.example.test",
  verifyToken: "tok",
  verifiedAt: null,
  rootUrl: null,
  notFoundUrl: null,
};

function list(links: unknown[]) {
  return {
    "/api/links": {
      links,
      total: links.length,
      domains: [domain],
      folders: [],
    },
    "/api/links/tags": {
      tags: [{ id: "t1", name: "Flyers", color: "#336699" }],
    },
    "/api/profile/columns": { columns: {} },
  };
}

test("each link says where it lives, what it does and what it is part of", async () => {
  server = serve(
    list([
      link({
        id: "a",
        key: "spring",
        domainId: "d1",
        hasPassword: true,
        trackConversion: true,
        testVariants: [
          { url: "https://a.test", percent: 50 },
          { url: "https://b.test", percent: 50 },
        ],
        clicks: 41,
        people: 30,
        tagIds: ["t1"],
      }),
      link({ id: "b", key: "menu", clicks: 0 }),
    ]),
  );
  const screen = await draw("links");
  const text = screen.text();
  expect(text).toContain("go.example.test/spring");
  expect(text).toContain("password · 2-way test · tracking sales");
  expect(text).toContain("Flyers");
  expect(text).toContain("41");
  // Followed links are archived; one nobody has followed is deleted.
  expect(button("archive", screen.node)).toBeDefined();
  expect(button("delete", screen.node)).toBeDefined();
  screen.stop();
});

test("archiving a followed link sends a delete, which the server keeps", async () => {
  server = serve(list([link({ id: "a", clicks: 3 })]));
  const screen = await draw("links");
  await press("archive", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/links/a" }),
  );
  screen.stop();
});

test("nothing yet says what a short link is for", async () => {
  server = serve(list([]));
  const screen = await draw("links-list");
  expect(screen.text()).toContain("No links yet");
  screen.stop();
});

test("a new link sends where it goes and leaves the name to the server", async () => {
  server = serve({ ...list([]), "POST /api/links": { link: link({}) } });
  const screen = await draw("links");
  await press("New link");
  type(field("Send people to"), "https://example.test/autumn");
  await press("Make it");
  const made = server.calls.find((c) => c.method === "POST");
  expect(made?.path).toBe("/api/links");
  const body = JSON.parse(made?.body ?? "{}");
  expect(body.url).toBe("https://example.test/autumn");
  // Blank, so absent: the server makes one up rather than refusing "".
  expect("key" in body).toBe(false);
  screen.stop();
});

test("the analytics add up the funnel and name each split's destination", async () => {
  server = serve({
    "/api/links": { links: [link({})], domains: [], total: 1 },
    "/api/links/analytics/funnel": {
      clicks: 120,
      people: 90,
      leads: 12,
      sales: 3,
      salesCents: 45_000,
      variants: [
        {
          url: "https://a.test",
          clicks: 60,
          people: 45,
          leads: 8,
          sales: 2,
          salesCents: 30_000,
        },
      ],
    },
    "/api/links/analytics": {
      rows: [{ value: "US", clicks: 70, people: 50 }],
      geography: { placed: true, fileConfigured: true },
    },
    "/api/links/analytics/timeseries": {
      by: "day",
      rows: [
        { at: "2026-11-01", clicks: 5 },
        { at: "2026-11-02", clicks: 9 },
      ],
    },
    "/api/links/analytics/by-link": {
      rows: [
        {
          linkId: "l1",
          key: "spring",
          url: "https://x.test",
          clicks: 120,
          leads: 12,
          sales: 3,
          salesCents: 45_000,
        },
      ],
    },
  });
  const screen = await draw("links-analytics");
  const text = screen.text();
  expect(text).toContain("120");
  expect(text).toContain("$450.00");
  expect(text).toContain("How the split did");
  expect(text).toContain("https://a.test");
  expect(text).toContain("When the clicks came");
  expect(text).toContain("2026-11-02");
  screen.stop();
});

test("a domain is added by its name, and an unverified one says so", async () => {
  server = serve({
    "/api/links/domains": { domains: [domain] },
    "POST /api/links/domains": { domain },
    "/api/links/settings": {
      visitorWindowDays: 90,
      storeAddresses: false,
      addressRetentionDays: 30,
      hasTrackingKey: false,
      addressesHeld: 0,
    },
    "/api/links/tracking-snippet": {
      snippet: "<script src=x></script>",
      leadExample: "lead()",
      saleExample: "sale()",
    },
    "/api/links/webhooks": { webhooks: [] },
  });
  const screen = await draw("links-settings");
  expect(screen.text()).toContain("go.example.test");
  expect(screen.text()).toContain("Your own domain");

  type(field("Domain"), "links.example.test");
  const add = [...screen.node.querySelectorAll("button")].find((b) =>
    /^Add/.test(b.textContent ?? ""),
  );
  expect(add).toBeDefined();
  await press(add?.textContent?.trim() ?? "", screen.node);
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/links/domains",
  );
  expect(JSON.parse(sent?.body ?? "{}").host).toBe("links.example.test");
  screen.stop();
});
