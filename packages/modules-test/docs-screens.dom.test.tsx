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
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
} from "./module-screen";

installRuntime();
await import("../modules/mod-docs/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The documentation module's screens: the pages a repository published, how
 * the site looks, and where the pages are read from.
 *
 * What a person needs from them is mostly a sentence — published or draft,
 * connected or not, how many pages a sync found — so those are read back,
 * with what each save sends.
 */
let server = serve({});
afterEach(() => server.restore());

function page(over: Record<string, unknown>) {
  return {
    id: "p1",
    slug: "getting-started",
    title: "Getting started",
    sidebarLabel: null,
    description: "The first ten minutes.",
    body: "# Hello",
    categoryId: "c1",
    locale: "en",
    tags: ["intro"],
    keywords: [],
    draft: false,
    unlisted: false,
    updatedAt: "2026-11-20T00:00:00.000Z",
    ...over,
  };
}

const site = {
  title: "Handbook",
  tagline: "How we work",
  logoUrl: null,
  faviconUrl: null,
  hostname: null,
  basePath: "/docs",
  editUrlTemplate: null,
  sidebarAutoCollapse: false,
  primaryColor: "#2e8555",
  fontFamily: null,
  defaultColorMode: "light",
  colorModeSwitch: true,
  respectPrefersColorScheme: true,
  indexable: true,
  sidebarHideable: false,
  showBreadcrumbs: true,
  showLastUpdated: true,
  navbar: [{ label: "Blog", href: "/blog", position: "right" }],
  footer: [{ title: "More", items: [{ label: "Status", href: "/status" }] }],
  footerCopyright: "© Harbour Bakery",
  footerStyle: "dark",
  announcement: null,
};

const versions = [
  {
    id: "v2",
    label: "2.0",
    slug: "",
    banner: "none",
    isDefault: true,
    isCurrent: true,
    repositoryPath: null,
    repositoryBranch: null,
  },
  {
    id: "v1",
    label: "1.x",
    slug: "1.x",
    banner: "unmaintained",
    isDefault: false,
    isCurrent: false,
    repositoryPath: "docs/v1",
    repositoryBranch: null,
  },
];

const locales = [
  {
    id: "l1",
    code: "en",
    label: "English",
    direction: "ltr",
    isDefault: true,
    repositoryPath: null,
  },
  {
    id: "l2",
    code: "fr",
    label: "Français",
    direction: "ltr",
    isDefault: false,
    repositoryPath: "i18n/fr",
  },
];

function pagesRoutes(pages: unknown[]) {
  return {
    "/api/docs/pages": { pages, total: pages.length },
    "/api/docs/site": { site, versions, locales },
    "/api/docs/categories": { categories: [{ id: "c1", label: "Basics" }] },
    "/api/profile/columns": { columns: {} },
    "POST /api/docs/preview": {
      html: "<h1>Hello</h1>",
      usesMath: false,
      usesMermaid: true,
    },
  };
}

test("each page says its address, its section and whether it is out", async () => {
  server = serve(
    pagesRoutes([
      page({}),
      page({ id: "p2", slug: "secrets", title: "Secrets", draft: true }),
      page({
        id: "p3",
        slug: "old",
        title: "Old",
        unlisted: true,
        categoryId: null,
      }),
    ]),
  );
  const screen = await draw("docs-pages");
  const text = screen.text();
  expect(text).toContain("3 pages");
  expect(text).toContain("/getting-started");
  expect(text).toContain("Basics");
  expect(text).toContain("Published");
  expect(text).toContain("Draft");
  expect(text).toContain("Unlisted");
  // Two versions, so the version menu is offered.
  expect(screen.node.querySelector('[aria-label="Version"]')).not.toBeNull();
  screen.stop();
});

test("a page opens on what its frontmatter said, and a preview of it", async () => {
  server = serve(pagesRoutes([page({})]));
  const screen = await draw("documentation");
  await press("Getting started", screen.node);
  const text = screen.text();
  expect(text).toContain("The first ten minutes.");
  expect(text).toContain("intro");
  expect(text).toContain("draws a diagram");
  const preview = server.calls.find((c) => c.path === "/api/docs/preview");
  expect(JSON.parse(preview?.body ?? "{}")).toEqual({ body: "# Hello" });
  await press("Back to pages", screen.node);
  expect(screen.text()).toContain("1 page");
  screen.stop();
});

test("nothing published yet points at where to connect", async () => {
  server = serve(pagesRoutes([]));
  const screen = await draw("docs-pages");
  expect(screen.text()).toContain("Nothing published yet");
  screen.stop();
});

test("no site yet offers to make one", async () => {
  server = serve({
    "/api/docs/site": { site: null, versions: [], locales: [] },
    "PUT /api/docs/site": {},
  });
  const screen = await draw("docs-site");
  expect(screen.text()).toContain("No documentation site yet");
  await press("Create a documentation site", screen.node);
  const made = server.calls.find((c) => c.method === "PUT");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({ title: "Documentation" });
  screen.stop();
});

test("the site's look saves only what was changed", async () => {
  server = serve({
    "/api/docs/site": { site, versions, locales },
    "PUT /api/docs/site": {},
  });
  const screen = await draw("docs-site");
  expect(field("Title").value).toBe("Handbook");
  expect(button("Save", screen.node)?.disabled).toBe(true);

  type(field("Tagline"), "How the bakery runs");
  const blog = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Label of navbar link 1"]',
  );
  if (!blog) throw new Error("no navbar label");
  type(blog, "News");
  await press("Save", screen.node);
  const sent = server.calls.find((c) => c.method === "PUT");
  const body = JSON.parse(sent?.body ?? "{}");
  expect(body.tagline).toBe("How the bakery runs");
  expect(body.navbar).toEqual([
    { label: "News", href: "/blog", position: "right" },
  ]);
  expect("title" in body).toBe(false);
  screen.stop();
});

test("versions and languages are added, promoted and removed", async () => {
  server = serve({
    "/api/docs/site": { site, versions, locales },
    "POST /api/docs/versions": {},
    "PATCH /api/docs/versions/v1": {},
    "POST /api/docs/locales": {},
    "DELETE /api/docs/locales/l2": {},
  });
  const screen = await draw("docs-site");
  const text = screen.text();
  expect(text).toContain("unmaintained");
  expect(text).toContain("Français");

  await press("Make default", screen.node);
  const promoted = server.calls.find((c) => c.method === "PATCH");
  expect(promoted?.path).toBe("/api/docs/versions/v1");
  expect(JSON.parse(promoted?.body ?? "{}")).toEqual({ isDefault: true });

  const name = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Name of the new version"]',
  );
  if (!name) throw new Error("no version name box");
  type(name, "3.0");
  await press("Add version", screen.node);
  const added = server.calls.find(
    (c) => c.path === "/api/docs/versions" && c.method === "POST",
  );
  expect(JSON.parse(added?.body ?? "{}").label).toBe("3.0");

  const code = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Code of the new language"]',
  );
  if (!code) throw new Error("no language code box");
  type(code, "de");
  await press("Add language", screen.node);
  const language = server.calls.find((c) => c.path === "/api/docs/locales");
  expect(JSON.parse(language?.body ?? "{}").code).toBe("de");

  // The language's Delete asks first; the version's is the one before it.
  const deletes = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Delete",
  );
  expect(deletes).toHaveLength(2);
  await act(async () => deletes[1]?.click());
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  await press("Delete it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/docs/locales/l2" }),
  );
  screen.stop();
});

const connection = {
  repository: "harbour/handbook",
  branch: "main",
  path: "docs",
  hasToken: true,
  autoSync: true,
  lastSyncAt: "2026-12-01T00:00:00.000Z",
  lastSyncStatus: "ok",
  lastSyncMessage: "12 pages",
  lastSyncProblems: ["intro.md has no title"],
};

test("the connection saves without the token unless one was typed", async () => {
  server = serve({
    "/api/docs/connection": { connection },
    "PUT /api/docs/connection": {},
    "POST /api/docs/connection/test": {
      ok: true,
      account: "harbour",
      private: true,
      defaultBranch: "main",
      files: 12,
    },
    "POST /api/docs/sync": { ok: true, pages: 12, removed: 2 },
  });
  const screen = await draw("docs-settings");
  expect(screen.text()).toContain("12 pages");
  expect(screen.text()).toContain("intro.md has no title");

  type(field("Branch"), "live");
  await press("Save", screen.node);
  const saved = JSON.parse(
    server.calls.find((c) => c.method === "PUT")?.body ?? "{}",
  );
  expect(saved).toEqual({
    repository: "harbour/handbook",
    branch: "live",
    path: "docs",
  });

  await press("Test connection", screen.node);
  expect(screen.text()).toContain("Private repository belonging to harbour");

  await press("Sync now", screen.node);
  expect(screen.text()).toContain("12 pages published, 2 removed.");

  await press("Remove token", screen.node);
  await press("Remove it");
  const removal = server.calls.filter((c) => c.method === "PUT").at(-1);
  expect(JSON.parse(removal?.body ?? "{}").removeToken).toBe(true);
  screen.stop();
});

test("a failed test says why, and a refused save is shown", async () => {
  server = serve({
    "/api/docs/connection": { connection: { ...connection, hasToken: false } },
    "PUT /api/docs/connection": new Refusal(
      422,
      "That repository name has a space in it.",
    ),
    "POST /api/docs/connection/test": {
      ok: false,
      error: "The repository was not found.",
    },
  });
  const screen = await draw("docs-settings");
  expect(button("Remove token", screen.node)).toBeUndefined();
  await press("Test connection", screen.node);
  expect(screen.text()).toContain("Not connected");
  expect(screen.text()).toContain("The repository was not found.");
  await press("Save", screen.node);
  expect(screen.text()).toContain("has a space in it");
  await act(async () => {});
  screen.stop();
});
