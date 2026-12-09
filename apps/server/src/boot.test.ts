import { afterAll, expect, test } from "bun:test";
import { auth, roles } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, schema } from "@sentrello/db";
import { isEnabled } from "@sentrello/db/modules";
import { eq, like, sql } from "@sentrello/db/orm";
import {
  addCrawlable,
  addPersonalData,
  addSearchProvider,
  allCrawlable,
  clearCrawlable,
  clearPersonalData,
  clearSearchProviders,
  defineModule,
  personalDataSources,
  registerForTest,
  type SentrelloEnv,
  type SentrelloModule,
  searchProviders,
} from "@sentrello/module-sdk";
import { Hono } from "hono";
import { loadModules } from "./loader";
import { failedBundles } from "./optional-modules";

/**
 * A signed-in caller, because `/api/_meta` names the version and every module
 * a business runs — the first thing anyone probing an instance wants, and
 * none of it any use before signing in.
 */
async function signedIn(): Promise<{
  headers: Headers;
  email: string;
  organizationId: string;
  cleanUp: () => Promise<void>;
}> {
  const email = `boot-${crypto.randomUUID().slice(0, 8)}@x.test`;
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({ cookie });

  /**
   * And a business to belong to, because the real first-run path creates one:
   * `/api/bootstrap` signs the owner up and immediately creates their
   * organization. A signed-in user who is a member of nothing is a billing
   * account, not staff, and the shell now treats the two differently — so a
   * test that skipped this would be asserting against a person who does not
   * exist in production.
   */
  const suffix = crypto.randomUUID().slice(0, 8);
  const org = await auth.api.createOrganization({
    body: { name: `Boot ${suffix}`, slug: `boot-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create the test organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  return {
    headers,
    email,
    organizationId: org.id,
    // Left behind, any owner makes the instance look claimed and every
    // bootstrap test then fails on a database this one dirtied.
    cleanUp: async () => {
      const [u] = await db
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.email, email));
      if (!u) return;
      await db.delete(schema.member).where(eq(schema.member.userId, u.id));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, org.id));
      await db.delete(schema.session).where(eq(schema.session.userId, u.id));
      await db.delete(schema.account).where(eq(schema.account.userId, u.id));
      await db.delete(schema.user).where(eq(schema.user.id, u.id));
    },
  };
}

/**
 * A safety net, because one missed cleanup poisons other files.
 *
 * Every sign-in here creates an organization — the real first-run path does,
 * so a test owner without one is a person who cannot exist. But an
 * organization left behind makes the instance look *claimed*, and the
 * bootstrap tests in another file then fail with 409s that have nothing to do
 * with them. That happened. Per-test cleanup still runs; this catches whatever
 * it misses.
 */
afterAll(async () => {
  /*
   * The three registries this file writes into by hand.
   *
   * `loadModules` clears all ten at every load, which is what the cases here
   * are about — but the ones that register a `gone` module to prove the loader
   * empties it leave their registration behind when they run last. Each of
   * these outlives a file, so a prefix left here is a prefix another suite's
   * `noindex` header answers with.
   */
  clearCrawlable();
  clearPersonalData();
  clearSearchProviders();
  const strays = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .where(like(schema.organizations.slug, "boot-%"));
  for (const org of strays) {
    await db
      .delete(schema.member)
      .where(eq(schema.member.organizationId, org.id));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
  }

  const users = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(like(schema.user.email, "boot-%@x.test"));
  for (const u of users) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

function mod(id: string, optional: boolean, requires?: string[]) {
  return defineModule({
    id,
    optional,
    requires,
    register(ctx) {
      ctx.registerNav({ id, label: id, order: id === "crm" ? 10 : 20 });
      ctx.registerPermission(`${id}:read`);
      ctx.app.get(`/api/${id}`, (c) => c.json({ ok: id }));
    },
  });
}

test("a module loads", () => {
  const app = new Hono<SentrelloEnv>();
  const { loaded, nav, permissions } = loadModules(app, [mod("crm", false)]);
  expect(loaded).toEqual(["crm"]);
  // the module that registered the entry travels with it: the browser fetches
  // that module's screens, and a nav id is not always a module id
  expect(nav).toEqual([
    { id: "crm", label: "crm", order: 10, moduleId: "crm" },
  ]);
  expect(permissions).toEqual(["crm:read"]);
});

/**
 * A nav id is a URL, so two modules cannot share one.
 *
 * Every other registry the SDK offers is keyed by module and id together now,
 * which is what makes two modules choosing the same obvious word harmless.
 * This one cannot be: the id is the path a person bookmarks and the key the
 * browser matches a module's screens against. And it was not merely appending
 * a second entry — `visibleTo` and `requires` are held against this id, so the
 * later module silently took the earlier one's permission gate off its screen.
 *
 * Refused, and said out loud with both modules named.
 */
test("a nav id another module already has is refused rather than replacing it", () => {
  const first = defineModule({
    id: "invoicing",
    register(ctx) {
      ctx.registerNav({
        id: "money",
        label: "Invoices",
        requires: {
          invoices: ["read"],
        },
      });
    },
  });
  const second = defineModule({
    id: "shop",
    register(ctx) {
      ctx.registerNav({ id: "money", label: "Takings" });
    },
  });

  const said: string[] = [];
  const wasError = console.error;
  console.error = (...args: unknown[]) => said.push(args.join(" "));
  let loaded: ReturnType<typeof loadModules>;
  try {
    loaded = loadModules(new Hono<SentrelloEnv>(), [first, second]);
  } finally {
    console.error = wasError;
  }

  // One entry, and it is the one that claimed the word first.
  expect(loaded.nav.filter((n) => n.id === "money")).toEqual([
    { id: "money", label: "Invoices", moduleId: "invoicing" },
  ]);
  // And the permission the first module's screen needs is still the one held
  // against it — the whole reason a silent replacement was worse than a
  // duplicate.
  expect(loaded.navPermissions.get("money")).toEqual({ invoices: ["read"] });
  expect(said.join(" ")).toContain("shop");
  expect(said.join(" ")).toContain("invoicing");
});

test("every installed module loads, optional or not", () => {
  const { loaded } = loadModules(new Hono<SentrelloEnv>(), [
    mod("crm", false),
    mod("pro-core", false),
    mod("scheduling", true),
    mod("documents", true),
  ]);
  expect(loaded).toEqual(["crm", "pro-core", "scheduling", "documents"]);
});

test("module with an unmet `requires` is skipped", () => {
  const { loaded } = loadModules(new Hono<SentrelloEnv>(), [
    mod("reports", false, ["pro-core"]),
    mod("crm", false),
  ]);
  expect(loaded).toEqual(["crm"]);
});

test("dependency order is respected regardless of array order", () => {
  const { loaded } = loadModules(new Hono<SentrelloEnv>(), [
    mod("c", false, ["b"]),
    mod("b", false, ["a"]),
    mod("a", false),
  ]);
  expect(loaded).toEqual(["a", "b", "c"]);
});

test("a module's job reaches the host with its handler intact", async () => {
  let ran = 0;
  const withJob = defineModule({
    id: "scheduling",
    optional: true,
    register(ctx) {
      ctx.registerJob({
        name: "reminders",
        cron: "*/15 * * * *",
        handler: async () => {
          ran += 1;
        },
      });
    },
  });

  const { jobs } = loadModules(new Hono<SentrelloEnv>(), [
    withJob,
    defineModule({
      id: "documents",
      optional: true,
      register: (ctx) =>
        ctx.registerJob({ name: "reminders", handler: async () => {} }),
    }),
  ]);

  // namespaced, so two modules asking for "reminders" cannot collide
  expect(jobs.map((j) => j.name)).toEqual([
    "scheduling.reminders",
    "documents.reminders",
  ]);
  expect(jobs[0]?.cron).toBe("*/15 * * * *");

  await jobs[0]?.handler();
  expect(ran).toBe(1);
});

test("a job from a module that declined this host is never scheduled", () => {
  const { jobs } = loadModules(new Hono<SentrelloEnv>(), [
    defineModule({
      id: "scheduling",
      optional: true,
      available: () => false,
      register: (ctx) =>
        ctx.registerJob({
          name: "reminders",
          handler: async () => {
            throw new Error("must not run");
          },
        }),
    }),
  ]);
  expect(jobs).toEqual([]);
});

/**
 * Some modules belong on one machine only, by a flag in its environment. They
 * say so themselves, and the loader takes their word for it before anything is
 * registered: a module that only refused inside `register` would still have
 * its tables migrated and its screens served.
 */
test("a module that declines this host is not loaded at all", async () => {
  const app = new Hono<SentrelloEnv>();
  const ours = defineModule({
    ...mod("one-host-only", false),
    available: () => false,
  });

  const { loaded, nav } = loadModules(app, [ours, mod("crm", false)]);

  expect(loaded).toEqual(["crm"]);
  expect(nav.map((n) => n.id)).toEqual(["crm"]);
  expect((await app.request("http://localhost/api/one-host-only")).status).toBe(
    404,
  );
});

test("a skipped module registers no routes", async () => {
  const app = new Hono<SentrelloEnv>();
  loadModules(app, [mod("scheduling", true, ["absent"])]);
  const res = await app.request("http://localhost/api/scheduling");
  expect(res.status).toBe(404);
});

test("/healthz boots and says what loaded", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(new Request("http://localhost/healthz"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    status: "ok",
    // Answered by asking the database, not by assuming it. A wiped instance
    // used to report "ok" here while every sign-in returned 500.
    database: "ok",
    // Baked into the image at build time; "unknown" outside a released one,
    // which is the honest answer when running from a checkout.
    version: "unknown",
    modules_loaded: [
      "dashboard",
      "crm",
      // One module now: quotes, invoices, the ledger and the returns are one
      // subject, and the split into two was ours rather than the business's.
      "money",
      "settings",
      "profile",
      "users",
      // Taking old records off this server.
      "archive",
      "account",
      // And the optional modules under `packages/modules`, which a checkout
      // carries all of. In the order `OPTIONAL_MODULE_PACKAGES` asks for them.
      "pro-core",
      "pro-projects",
      "pro-accounting",
      "scheduling",
      "shop",
      "pos",
      "documents",
      "newsletter",
      "docs",
      "seo",
      "subscriptions",
      "links",
    ],
    // A bundle that will not load is reported rather than only logged: it
    // takes every feature of that module with it.
    modules_failed: [],
    // And a job the queue would not have, which is the same fault one process
    // further in: the module loads, its screens work, and the nightly thing it
    // is there for never happens.
    jobs_unusable: [],
    // Null until the nightly sweep has run in this process — which after a
    // restart is simply true. Once it has, monitoring reads the backlog and
    // the time here, because a housekeeping job that quietly stopped is how
    // a self-hosted disk fills.
    retention: null,
    /*
     * And the disk under all of it, which is the one that ends a working day:
     * PostgreSQL refuses writes when it fills, so no invoice can be raised. A
     * real reading here, so the field is asserted as a shape rather than a
     * value — `null` only on a platform that cannot answer `statfs`.
     */
    disk: {
      percentUsed: expect.any(Number),
      freeBytes: expect.any(Number),
    },
    /*
     * And how many businesses are in here, which is meant to be one. Two
     * switches off every public page in the product — a storefront, a booking
     * page, a signup form — because with no session nothing can tell them
     * apart, and that refusal was silent until it was reported here. A shape
     * rather than a value: this suite's own organisations come and go.
     */
    organizations: expect.any(Number),
  });
});

test("/healthz reports degraded when the database has not been migrated", async () => {
  // The failure this endpoint exists to catch, reproduced rather than
  // described: the demo's reset emptied its database on 2026-08-22, the
  // migration that should have refilled it was killed part-way, and /healthz
  // went on answering "ok" for seven hours while every sign-in returned 500.
  const server = (await import("./index")).default;

  await db.execute(sql`alter table "user" rename to "user__healthz_test"`);
  try {
    const res = await server.fetch(new Request("http://localhost/healthz"));
    const body = (await res.json()) as { status: string; database: string };
    expect(body.database).toBe("unmigrated");
    expect(body.status).toBe("degraded");
  } finally {
    await db.execute(sql`alter table "user__healthz_test" rename to "user"`);
  }

  // And back to ok once the table is there again, so the test proves the
  // check reads the database rather than latching on first call.
  const after = await server.fetch(new Request("http://localhost/healthz"));
  expect(((await after.json()) as { database: string }).database).toBe("ok");
});

test("/healthz reports the version the image was built with", async () => {
  // "Which version are you on?" is the first question of every support
  // conversation, and the only way to answer it used to be docker inspect.
  process.env.SENTRELLO_VERSION = "9.9.9";

  // A fresh module registry, because index.ts reads the variable once at load.
  const mod = await import(`./index?version-test=${Date.now()}`);
  const res = await mod.default.fetch(new Request("http://localhost/healthz"));
  const body = (await res.json()) as { version: string };
  expect(body.version).toBe("9.9.9");

  process.env.SENTRELLO_VERSION = undefined;
});

test("/api/_meta exposes only the nav the loaded modules registered", async () => {
  const server = (await import("./index")).default;

  // Anonymous callers are told nothing at all.
  const anonymous = await server.fetch(
    new Request("http://localhost/api/_meta"),
  );
  expect(anonymous.status).toBe(401);

  const { headers, cleanUp } = await signedIn();
  const res = await server.fetch(
    new Request("http://localhost/api/_meta", { headers }),
  );
  const body = (await res.json()) as {
    nav: { id: string }[];
    loaded: string[];
  };
  // Sorted by each entry's own `order`, globally — so a module's children
  // interleave with another module's, because both number their pages from 1.
  // That is cosmetic here: the sidebar never reads this flat sequence, it
  // groups by parent (`childrenOf` in `app-shell.tsx`), and the order within
  // a parent is asserted by the console test further down. What this list is
  // for is the set: every entry the loaded modules registered and nothing
  // else. The optional modules that are sold as their own section — the shop,
  // booking, the newsletter — are loaded and absent, because nobody here has
  // turned one on.
  expect(body.nav.map((n) => n.id)).toEqual([
    "dashboard",
    "crm-dashboard",
    // The Users console's eight screens sit at orders 1-8, so they land
    // among the CRM's pages here. `users` keeps its id so /users still opens
    // the people list rather than a heading.
    "users",
    "contacts",
    "user-groups",
    "companies",
    "user-policies",
    "deals",
    "user-sessions",
    "forms",
    // `pro-core`'s pages under the CRM, interleaved with the console's for the
    // reason given above: the trash, the mailbox, notes, automations, formulas.
    "crm-trash",
    "user-auth",
    "mailbox",
    "user-providers",
    "crm-notes",
    "user-events",
    "workflows",
    "user-api-keys",
    "crm-formulas",
    /*
     * The CRM's settings moved from 5 to 9, which is why they sit here now
     * rather than three lines up.
     *
     * At 5 they sat between the deals and the notes, mailbox and automations
     * — in the middle of the module, above things somebody uses every day.
     * Settings are settings: they go at the bottom, under their own heading
     * in the panel.
     */
    "crm-settings",
    "crm",
    /*
     * Money, and then its pages.
     *
     * The pages kept their own ids, which is deliberate: a nav id is the address
     * in the browser, so everything anybody had bookmarked is where it was. Only
     * the module they belong to changed, and with it the one icon on the rail.
     */
    "money",
    "invoicing-dashboard",
    "quotes",
    "invoicing",
    // Recurring invoices, from `pro-accounting`. No "subscriptions": that is
    // an optional module nobody here has turned on.
    "recurring",
    /*
     * From here the sequence is Money's, not each half's.
     *
     * Invoicing numbered its pages around 20 and Accounting around 30, for a
     * world where each had its own menu. Read as one list that put the tax
     * returns second, between the invoices and the bank, and left two pages
     * sharing 20.5 so their relative position was whatever the sort did that
     * run. Money arranges both halves now, so the numbers are Money's: getting
     * paid, spending, banking, the books, then tax.
     *
     * Money's own head (18.8) and dashboard (18.9) still lead, which is why the
     * sections begin at 19 rather than 10 — below them and the module sorted
     * after its own pages.
     */
    // Spending: bills, from `pro-accounting`, then what was spent.
    "accounting-bills",
    "accounting-money",
    /*
     * No "accounting-accounts" under Banking. The chart of accounts is a list
     * of ledger codes and was read as a list of bank accounts for as long as
     * it sat there; it is under the books now, where it is. The banking
     * screen is the only thing under that heading.
     */
    "accounting-banking",
    /*
     * The books. No "accounting" entry: it was this module's head before
     * Money composed the two halves, and `App.tsx` opens the summary for it —
     * two rows onto one screen.
     */
    "accounting-summary",
    "accounting-journal",
    "accounting-reports",
    "accounting-accounts",
    "accounting-budgets",
    "accounting-assets",
    /*
     * Tax last, which is the point of the rearrangement.
     *
     * `invoicing-us-tax` was 20.5 and sat between the invoices and the invoice
     * settings. A return is a deliberate act with a legal declaration attached,
     * and somebody looking for one on a quarter-end deadline should find a
     * heading rather than read down a list of sixteen.
     */
    "invoicing-us-tax",
    // No "accounting-vat" and no "accounting-ca-tax" here: a fresh
    // organization has chosen no tax regimes explicitly and defaults to US
    // sales tax alone (see `@sentrello/db/tax-regimes`), so the UK VAT and
    // Canadian tax screens — each a deliberate act with a legal declaration
    // attached — are not offered until this business says it operates there.
    /*
     * And Money's settings last, under their own heading, which is the rule
     * everywhere in the product now. They sat above the tax returns before,
     * third of four under "Getting paid" — a screen opened twice a year in
     * the middle of the ones opened twice a day. `nav-settings-last.test.ts`
     * is the guard.
     */
    "invoicing-settings",
    // The tax settings `pro-accounting` adds, after Money's own.
    "accounting-tax",
    "settings",
    // Settings' own pages, so nobody hunts for a VAT number past the updates.
    "settings-business",
    "settings-integrations",
    "settings-updates",
    "settings-modules",
    // Answering somebody who asks what is held about them, which has a legal
    // deadline — so it sits beside the other settings rather than inside one.
    "settings-privacy",
    // Taking old records off this server, beside the other settings for the
    // same reason: it is a decision about the instance, not about the books.
    "settings-archive",
    // The console heading itself, at order 91 with the other Configure
    // entries — last, because its children numbered themselves from 1.
    "users-console",
  ]);
  // Loaded is not the same as offered: the shop is here and has no entry
  // above, because nobody has turned it on.
  expect(body.loaded).toContain("pro-core");
  expect(body.loaded).toContain("shop");
  expect(body.nav.map((n) => n.id)).not.toContain("shop");

  // The shell is told what loaded, and nothing about a tier or a bill.
  expect(body).not.toHaveProperty("tier");
  expect(body).not.toHaveProperty("billingGraceUntil");

  /**
   * And nothing about dashboard widgets. The layout endpoint is where
   * widgets are offered, filtered per reader; _meta carrying them too would
   * be a second copy to leak from.
   */
  const meta = JSON.stringify(body);
  /*
   * Core computes every figure in the ledger charts. `who-owes` is the one to
   * assert on: its route lives in `pro-accounting`, and whether or not that
   * is loaded, _meta is not where a widget is named.
   */
  expect(meta).not.toContain("who-owes");

  // The same discipline on the layout endpoint itself, through the real
  // loader: the reader is offered the panels this instance can draw and
  // never told about the ones it cannot.
  const layoutRes = await server.fetch(
    new Request("http://localhost/api/dashboard/layout", { headers }),
  );
  expect(layoutRes.status).toBe(200);
  const layout = JSON.stringify(await layoutRes.json());
  expect(layout).toContain('"dashboard:money"');
  expect(layout).toContain("revenue-trend");
  // Offered, because `pro-accounting` is loaded here and its route answers.
  // The test below holds the rule both ways round: disclosed if and only if
  // the route behind it can answer.
  expect(layout).toContain("who-owes");

  await cleanUp();
});

/**
 * A report widget is offered to a reader only when its own route can
 * actually answer them — and never the other way round.
 *
 * `visibleWidgets` in the dashboard module decides what a reader is told
 * about; for the four report panels, what actually answers lives in a
 * different module's routes (Core's own accounting bundle for
 * `balance-sheet`, `pro-accounting`'s for the rest) — not in the dashboard's
 * own `/api/dashboard/widgets`. The two bugs this guards against were both
 * the same shape: the widget was offered while the route behind it did not
 * exist on this instance at all.
 *
 * So this checks the two sides against each other: whatever the layout
 * endpoint discloses, the matching route must actually answer; whatever it
 * withholds, the route must not. Run against the real boot, with the real
 * accounting module's real routes, not a fake or a stub — so the route a
 * widget names in `ANSWERED_ELSEWHERE` and the route its renderer fetches
 * only ever drift apart in a way this test can see.
 *
 * What this cannot catch: a route that answers 200 but returns the wrong
 * data (a widget pointed at somebody else's report), or a fifth report
 * widget added to the layout without adding its path to `REPORT_ROUTE`
 * below — that map is Core's own web shell's routing
 * (`apps/web/src/routes/dashboard.tsx`), which nothing ties to the widget
 * declaration at the type level either. Both are narrower failures than
 * "disclosed and broken," which is the one that has shipped twice.
 */
test("a report widget is disclosed to a reader if and only if its own route can answer them", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();

  const layoutRes = await server.fetch(
    new Request("http://localhost/api/dashboard/layout", { headers }),
  );
  const layout = (await layoutRes.json()) as { widgets: { id: string }[] };
  const offered = new Set(layout.widgets.map((w) => w.id));

  // The path each report widget's own renderer fetches, from
  // apps/web/src/routes/dashboard.tsx. Every id matches its own
  // `/api/reports/<id>` except "who-owes", which reads the aged-debt report
  // under its own name.
  const REPORT_ROUTE: Record<string, string> = {
    "balance-sheet": "/api/reports/balance-sheet",
    "cash-flow": "/api/reports/cash-flow",
    "trial-balance": "/api/reports/trial-balance",
    "who-owes": "/api/reports/accounts-receivable",
  };

  for (const [id, path] of Object.entries(REPORT_ROUTE)) {
    const res = await server.fetch(
      new Request(`http://localhost${path}`, { headers }),
    );
    // Panels are offered as `moduleId:id`; these are the dashboard's own.
    const key = `dashboard:${id}`;
    // 404 is "does not exist on this instance", the same answer a module
    // that never loaded gives for any of its routes. Disclosed must mean
    // answers, withheld must mean does not — never a mismatch either way.
    expect([id, offered.has(key)]).toEqual([id, res.status !== 404]);
  }

  await cleanUp();
});

test("a business sees only the tax regimes it has chosen, and turning one off never breaks an old report", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  headers.set("content-type", "application/json");

  const navIds = async () => {
    const res = await server.fetch(
      new Request("http://localhost/api/_meta", { headers }),
    );
    const body = (await res.json()) as { nav: { id: string }[] };
    return body.nav.map((n) => n.id);
  };

  // A fresh instance defaults to US sales tax alone — never anything the
  // business never said it operates in, and never an empty sidebar either.
  expect(await navIds()).toContain("invoicing-us-tax");
  expect(await navIds()).not.toContain("accounting-vat");
  expect(await navIds()).not.toContain("accounting-ca-tax");
  // EU VAT gates the One Stop Shop return the same way.
  expect(await navIds()).not.toContain("invoicing-oss");

  // Choosing UK VAT and Canada as well offers both screens immediately.
  const put = await server.fetch(
    new Request("http://localhost/api/tax-regimes", {
      method: "PUT",
      headers,
      body: JSON.stringify({ regimes: ["uk-vat", "ca-tax"] }),
    }),
  );
  expect(put.status).toBe(200);
  expect(await navIds()).toContain("accounting-vat");
  expect(await navIds()).toContain("accounting-ca-tax");
  // US sales tax was not re-chosen, so it is offered no longer.
  expect(await navIds()).not.toContain("invoicing-us-tax");
  // And the regimes themselves, for a module screen to leave out another
  // market's forms: the 1099s are US paperwork.
  const meta = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as { taxRegimes: string[] };
  expect(meta.taxRegimes).toEqual(["uk-vat", "ca-tax"]);

  // And EU VAT, once chosen, puts the OSS return in the sidebar.
  await server.fetch(
    new Request("http://localhost/api/tax-regimes", {
      method: "PUT",
      headers,
      body: JSON.stringify({ regimes: ["uk-vat", "ca-tax", "eu-vat"] }),
    }),
  );
  expect(await navIds()).toContain("invoicing-oss");

  // The VAT return itself computes regardless — the nav entry is what is
  // gated, never the figures. Proven both while the regime is chosen and
  // after it is turned back off, so a business that stops selling in the UK
  // can still pull up what it filed while it did.
  const vatReturn = () =>
    server.fetch(
      new Request("http://localhost/api/accounting/vat-return", { headers }),
    );
  expect((await vatReturn()).status).toBe(200);

  await server.fetch(
    new Request("http://localhost/api/tax-regimes", {
      method: "PUT",
      headers,
      body: JSON.stringify({ regimes: ["us-sales-tax"] }),
    }),
  );
  expect(await navIds()).not.toContain("accounting-vat");
  // The screen is gone; the computation underneath it is not.
  expect((await vatReturn()).status).toBe(200);

  await cleanUp();
});

/**
 * An account that is a member of no organization was once shown the entire
 * sidebar — every screen offered, every route refusing them after the click.
 */
test("somebody who belongs to no business is offered nothing at all", async () => {
  const server = (await import("./index")).default;

  const { headers, email, cleanUp } = await signedIn();
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));

  const before = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as { nav: { id: string }[]; belongsHere: boolean };
  expect(before.nav.length).toBeGreaterThan(0);
  expect(before.belongsHere).toBe(true);

  // A real login, a member of no business. Scoped to this user, because
  // other tests are entitled to their own memberships.
  await db
    .delete(schema.member)
    .where(eq(schema.member.userId, user?.id as string));
  // And a session pointed at no business, which is what signing in gives an
  // account with no membership. One still pointed at a business it has left
  // is refused outright: that is somebody removed.
  await db
    .update(schema.session)
    .set({ activeOrganizationId: null })
    .where(eq(schema.session.userId, user?.id as string));

  const after = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as { nav: { id: string }[]; belongsHere: boolean };
  expect(after.nav).toEqual([]);
  expect(after.belongsHere).toBe(false);

  await cleanUp();
});

test("a module's screens are not served when the module did not load", async () => {
  const server = (await import("./index")).default;

  // Nothing here answers to this id, so its script must 404 rather than
  // merely be hidden by the interface.
  const res = await server.fetch(
    new Request("http://localhost/modules/no-such-module/ui.js"),
  );
  expect(res.status).toBe(404);

  // And the shell is told about screens for modules that loaded, and no
  // others.
  const { headers, cleanUp } = await signedIn();
  const meta = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as { ui: string[]; loaded: string[] };
  expect(meta.ui.filter((id) => !meta.loaded.includes(id))).toEqual([]);
  expect(meta.ui).not.toContain("no-such-module");
  await cleanUp();
});

test("a module id cannot be used to reach a file off the map", async () => {
  const server = (await import("./index")).default;

  for (const id of [
    "../../../etc/passwd",
    "..%2f..%2fpackage.json",
    "crm/../../secrets",
  ]) {
    const res = await server.fetch(
      new Request(`http://localhost/modules/${encodeURIComponent(id)}/ui.js`),
    );
    // The served path never comes from the request — the id is a map key, so
    // there is nothing to traverse.
    expect(res.status).toBe(404);
  }
});

test("why a module failed is not readable without a session", async () => {
  // The reason can quote an import error: not something to hand to the
  // internet, unlike /healthz which only names the module.
  const server = (await import("./index")).default;
  const res = await server.fetch(
    new Request("http://localhost/api/modules/failed"),
  );
  expect(res.status).toBe(401);
});

test("nothing answers at the address the licence used to have", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    const res = await server.fetch(
      new Request("http://localhost/api/license", { headers }),
    );
    // The shell answers unclaimed paths outside `/api`; inside it, nothing.
    expect(res.status).toBe(404);
  } finally {
    await cleanUp();
  }
});

test("a business route is 401 without a session", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(new Request("http://localhost/api/contacts"));
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "unauthorized" });
});

/**
 * A date that never existed is a 400, wherever it was read.
 *
 * `new Date` rolls the 30th of February forward to the 2nd of March rather
 * than refusing it, so a filter or a period parameter would quietly answer a
 * question about February with March. The parsers throw; this is the mapping
 * that turns the throw into something the person who typed it can act on,
 * rather than "something went wrong".
 */
test("an impossible date is a 400 that names it, not a 500", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    const res = await server.fetch(
      new Request("http://localhost/api/contacts?lastSeenAfter=2026-02-30", {
        headers,
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "2026-02-30",
    );
  } finally {
    await cleanUp();
  }
});

/**
 * An address whose escapes are not readable is not a broken instance.
 *
 * `%ff` is a percent escape that is not valid UTF-8, so `decodeURIComponent`
 * throws inside `c.req.param()` — and ten routes answered 500 and "something
 * went wrong" to it, as did the public short-link redirect, which anybody on the
 * internet can reach. Found on 29 September by asking an instance for wrong
 * things, which nothing had done before: a crawler or a mistyped link is not a
 * fault to report as a crash.
 */
test("an address with a bad escape is a 404, not a 500", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    for (const path of [
      "/api/contacts/%ff",
      "/api/invoices/%ff",
      "/api/accounting/transactions/%ff",
    ]) {
      const res = await server.fetch(
        new Request(`http://localhost${path}`, { headers }),
      );
      expect(res.status, `${path} should not be a 500`).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    }
  } finally {
    await cleanUp();
  }
});

/**
 * A body that is JSON and not an object is the caller's mistake.
 *
 * `null` parses, and then `const { x } = null` throws, so every route that
 * read its body that way answered 500 to it. Refused once, for all of them,
 * before any route runs; a webhook still reads its raw bytes afterwards.
 */
test("a body of null, a number or text is a 400, not a 500", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    headers.set("content-type", "application/json");
    headers.set("origin", process.env.SENTRELLO_BASE_URL ?? "http://localhost");
    for (const body of ["null", "5", '"text"']) {
      const res = await server.fetch(
        new Request("http://localhost/api/contacts", {
          method: "POST",
          headers,
          body,
        }),
      );
      expect(res.status, body).toBe(400);
      expect(await res.json()).toEqual({
        error: "the request body has to be a JSON object",
      });
    }
  } finally {
    await cleanUp();
  }
});

/*
 * And sign-in still reads its own body. Behind a real socket a request body is
 * a stream, and a cloned one wrapped in `new Request(raw, …)` never yields it,
 * which is how the check above first hung every sign-in. `server.fetch` with a
 * string body does not show it, so this one goes through a listening server.
 */
test("sign-in still reads its body after the body check", async () => {
  const server = (await import("./index")).default;
  const listening = Bun.serve({
    port: 0,
    fetch: (req, bun) => server.fetch(req, bun),
  });
  try {
    const res = await fetch(
      `http://localhost:${listening.port}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: process.env.SENTRELLO_BASE_URL ?? "http://localhost",
        },
        body: JSON.stringify({
          email: "nobody@example.test",
          password: "not-the-password",
        }),
        signal: AbortSignal.timeout(4000),
      },
    );
    expect(res.status).toBe(401);
  } finally {
    listening.stop(true);
  }
});

/*
 * And so does an ordinary route. If the hang above came from the clone itself
 * rather than from the sign-in handler re-wrapping the request, every JSON
 * write would hang behind a real socket, and only sign-in is exempt.
 */
test("a signed-in JSON write through a listening server is read, not hung", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  const listening = Bun.serve({
    port: 0,
    fetch: (req, bun) => server.fetch(req, bun),
  });
  try {
    headers.set("content-type", "application/json");
    headers.set("origin", process.env.SENTRELLO_BASE_URL ?? "http://localhost");
    const ok = await fetch(`http://localhost:${listening.port}/api/contacts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Through a socket",
        email: "socket@example.test",
      }),
      signal: AbortSignal.timeout(4000),
    });
    expect(ok.status).toBe(201);
    const refused = await fetch(
      `http://localhost:${listening.port}/api/contacts`,
      {
        method: "POST",
        headers,
        body: "null",
        signal: AbortSignal.timeout(4000),
      },
    );
    expect(refused.status).toBe(400);
  } finally {
    listening.stop(true);
    await cleanUp();
  }
});

/**
 * A change that changes nothing is the caller's mistake too.
 *
 * Every PATCH in this product builds a patch object from the fields it
 * recognises and then updates with it. A body naming none of them leaves that
 * object empty, and drizzle refuses an UPDATE with no SET — so five routes
 * answered 500 "something went wrong" to `PATCH … {}`. Found on 29 September
 * by asking every route in the product for wrong things, on a freshly
 * installed instance with every module on it.
 */
/**
 * A second business cannot be made from a browser.
 *
 * `POST /api/auth/organization/create` is Better Auth's own endpoint and
 * anybody signed in could call it. Two organisations switch off every public
 * page in the product — a storefront, a booking page, a signup form all arrive
 * with no session and nothing can tell the two apart — and the accident is not
 * undoable from inside the product, because deleting an organisation is refused.
 * So the second one is refused instead, with the reason.
 */
test("a second business is refused at the door", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    headers.set("content-type", "application/json");
    headers.set("origin", process.env.SENTRELLO_BASE_URL ?? "http://localhost");
    const res = await server.fetch(
      new Request("http://localhost/api/auth/organization/create", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Second Ltd",
          slug: `second-${Date.now()}`,
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain("built for one");
  } finally {
    await cleanUp();
  }
});

test("a patch with nothing in it is a 400, not a 500", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    headers.set("content-type", "application/json");
    for (const path of [
      "/api/invoicing/taxes/00000000-0000-0000-0000-000000000000",
      "/api/invoicing/items/00000000-0000-0000-0000-000000000000",
      "/api/invoicing/reminders/00000000-0000-0000-0000-000000000000",
      "/api/forms/00000000-0000-0000-0000-000000000000",
    ]) {
      const res = await server.fetch(
        new Request(`http://localhost${path}`, {
          method: "PATCH",
          headers,
          body: "{}",
        }),
      );
      expect(res.status, `${path} should not be a 500`).toBe(400);
      expect(await res.json()).toEqual({
        error: "there is nothing in that request to change",
      });
    }
  } finally {
    await cleanUp();
  }
});

/**
 * The other thing a body can be that the driver would have accepted.
 *
 * A text column takes whatever the driver hands it and the driver stringifies
 * an object, so `{"name": {}}` used to be *saved*: a view, a form, an invoice
 * note or a contact called "[object Object]", drawn on every screen, with
 * nothing anywhere having failed. Four routes refused it and 27 did not, which
 * is what a rule kept in the callers looks like after a few months.
 *
 * Asked of a route that had no check of its own, through the real server, so
 * what is proved is the floor and its answer rather than one handler.
 */
test("an object where text belongs is a 400 that names the field", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    headers.set("content-type", "application/json");
    const res = await server.fetch(
      new Request("http://localhost/api/views", {
        method: "POST",
        headers,
        body: JSON.stringify({
          resource: "contacts",
          name: {},
          view: { filters: {} },
        }),
      }),
    );
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("name");
    expect(error).toContain("[object Object]");
  } finally {
    await cleanUp();
  }
});

test("a body that is not JSON is a 400, not a crash", async () => {
  // Routes parse with `c.req.json()`; before the onError mapping, a stray
  // byte in the body answered "something went wrong" with a 500 and a stack
  // trace in the log, for what is the caller's typo.
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    headers.set("content-type", "application/json");
    const res = await server.fetch(
      new Request("http://localhost/api/contacts", {
        method: "POST",
        headers,
        body: "not json",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "the request body is not valid JSON",
    });
  } finally {
    await cleanUp();
  }
});

/**
 * Having a module and using it are different things.
 *
 * An instance that arrives with four optional modules on a Friday should not
 * show four half-configured screens in its sidebar on Monday. Being installed
 * decides what may run; this decides what has been set up, and until somebody
 * says so the answer is "not yet" rather than "no".
 */
test("an optional module stays out of the nav until it is turned on", async () => {
  const { nav, optional } = loadModules(new Hono<SentrelloEnv>(), [
    mod("crm", false),
    mod("scheduling", true),
  ]);

  // The loader still loads it — its routes and jobs are real. Only the way
  // in is withheld.
  expect(nav.map((n) => n.id)).toContain("scheduling");
  expect([...optional]).toEqual(["scheduling"]);

  const states = new Map([
    ["scheduling", { moduleId: "scheduling", enabled: false, enabledAt: null }],
  ]);
  const shown = nav.filter((item) =>
    optional.has(item.moduleId) ? isEnabled(states, item.moduleId) : true,
  );
  expect(shown.map((n) => n.id)).toEqual(["crm"]);

  // A module of Core's own is the product: nothing can hide it.
  expect(isEnabled(new Map(), "crm")).toBe(false);
  expect(shown.some((n) => n.id === "crm")).toBe(true);
});

/**
 * A screen somebody cannot open should not be offered.
 *
 * Found by inviting a colleague as Staff and looking at their sidebar: it
 * listed Settings, Bookkeeping and Roles, all of which answered 403 when
 * clicked. Being refused after clicking tells somebody twice that they cannot
 * do their job — once by the error, and once by the menu that suggested
 * otherwise.
 */
test("nav entries declare what they need, and the roles agree", () => {
  const withPermission = defineModule({
    id: "books",
    register(ctx) {
      ctx.registerNav({
        id: "bookkeeping",
        label: "Bookkeeping",
        requires: { bookkeeping: ["read"] },
      });
      ctx.registerNav({ id: "contacts", label: "Contacts" });
    },
  });

  const { nav, navPermissions } = loadModules(new Hono<SentrelloEnv>(), [
    withPermission,
  ]);

  // The requirement travels beside the entry, never inside the payload the
  // browser receives — it is not the browser's decision to make.
  expect(nav.every((n) => !("requires" in n))).toBe(true);
  expect(navPermissions.get("bookkeeping")).toEqual({ bookkeeping: ["read"] });
  expect(navPermissions.has("contacts")).toBe(false);

  // And the compiled roles answer it the way the routes do. Two of them:
  // Staff and Accounting are the business's own roles now, so what they allow
  // is asserted where they are defined rather than here.
  expect(roles.admin.authorize({ bookkeeping: ["read"] }).success).toBe(true);
  expect(roles.admin.authorize({ settings: ["update"] }).success).toBe(true);
  expect(roles.customer.authorize({ bookkeeping: ["read"] }).success).toBe(
    false,
  );
  // And `customer` answers no to everything but the page it lands on. It held
  // `invoicing: ["read"]` until 2026-09-28, which put five entries in the
  // sidebar of somebody outside the business — the exact fault this test is
  // about, on the one role that should have had the fewest of them.
  expect(roles.customer.authorize({ dashboard: ["read"] }).success).toBe(true);
  expect(roles.customer.authorize({ invoicing: ["read"] }).success).toBe(false);
});

/**
 * The sidebar draws itself from this: a section holds modules,
 * and a module holds its own pages. If the relationship is not in the payload
 * the browser has to guess it from naming, which is how the CRM's five screens
 * ended up as five siblings of the Shop.
 */
test("/api/_meta says which entries are a module's own pages", async () => {
  const server = (await import("./index")).default;

  const { headers, cleanUp } = await signedIn();
  const body = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as {
    nav: { id: string; group?: string; parent?: string; icon?: string }[];
  };

  const crm = body.nav.find((n) => n.id === "crm");
  expect(crm?.group).toBe("Sales");
  expect(crm?.parent).toBeUndefined();
  // The rail is icons alone, so a section entry without one is a blank square.
  expect(crm?.icon).toBeTruthy();

  const pages = body.nav.filter((n) => n.parent === "crm").map((n) => n.id);
  expect(pages).toEqual([
    "crm-dashboard",
    "contacts",
    "companies",
    "deals",
    // Forms is a CRM screen, not a module beside it: it has no data, no
    // permissions and no meaning of its own. Above Settings, because it is
    // where the CRM's records come from and Settings is configuration.
    "forms",
    // `pro-core`'s pages, which are the CRM's as far as anybody reading the
    // panel is concerned.
    "crm-trash",
    "mailbox",
    "crm-notes",
    "workflows",
    "crm-formulas",
    "crm-settings",
  ]);

  // And selling stays together: quotes and the CRM in one section.
  expect(body.nav.find((n) => n.id === "quotes")?.group).toBe("Sales");

  await cleanUp();
});

test("Users opens out into the screens of a console, not one page", async () => {
  const server = (await import("./index")).default;

  const { headers, cleanUp } = await signedIn();
  const body = (await (
    await server.fetch(new Request("http://localhost/api/_meta", { headers }))
  ).json()) as {
    nav: { id: string; group?: string; parent?: string; icon?: string }[];
  };

  const parent = body.nav.find((n) => n.id === "users-console");
  expect(parent?.parent).toBeUndefined();
  expect(parent?.group).toBe("Configuration");
  // The rail is icons alone, so a section entry without one is a blank square.
  expect(parent?.icon).toBeTruthy();

  const pages = body.nav
    .filter((n) => n.parent === "users-console")
    .map((n) => n.id);
  expect(pages).toEqual([
    "users",
    "user-groups",
    "user-policies",
    "user-sessions",
    "user-auth",
    "user-providers",
    "user-events",
    "user-api-keys",
  ]);

  // `users` stays the id of the people screen rather than becoming the
  // heading, so a bookmark to /users still lands on the list.
  expect(body.nav.find((n) => n.id === "users")?.parent).toBe("users-console");

  await cleanUp();
});

/**
 * Every screen in the console is gated at `settings:["update"]`, including
 * including two that might seem to only need `read`, because the routes behind them are —
 * `GET /api/users/events` and `GET /api/users/sessions` each aggregate every
 * person in the business into one read.
 *
 * This is what holds them there. `/api/_meta` filters the nav by what the
 * caller may actually use, so a caller holding `settings:read` and nothing
 * more must see none of these entries: dropping any one of them to `read`
 * puts a menu item in front of somebody the route will answer 403.
 */
test("a caller with settings:read alone is offered none of the Users console", async () => {
  const server = (await import("./index")).default;

  const owner = await signedIn();

  // A role of this organization's own making that reads settings and changes
  // nothing — the shape every seeded policy except `admins` has.
  await db.insert(schema.organizationRole).values({
    id: crypto.randomUUID(),
    organizationId: owner.organizationId,
    role: "read-only",
    permission: JSON.stringify({ settings: ["read"] }),
  });

  const readerEmail = `boot-reader-${crypto.randomUUID().slice(0, 8)}@x.test`;
  const reader = await signUpAsOwner({
    email: readerEmail,
    password: "correct-horse-battery-staple",
    name: "A Reader",
  });
  const readerCookie = reader.headers.get("set-cookie");
  if (!readerCookie) throw new Error("sign-up returned no session cookie");
  const readerHeaders = new Headers({ cookie: readerCookie });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: owner.organizationId,
    userId: reader.response.user.id,
    role: "read-only",
    baseRole: "read-only",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: owner.organizationId },
    headers: readerHeaders,
  });

  const body = (await (
    await server.fetch(
      new Request("http://localhost/api/_meta", { headers: readerHeaders }),
    )
  ).json()) as { nav: { id: string; parent?: string }[] };

  // Positive assertion first: this caller really is being offered a nav, so
  // the absences below mean something.
  expect(body.nav.length).toBeGreaterThan(0);
  expect(body.nav.find((n) => n.id === "users-console")).toBeUndefined();
  expect(body.nav.filter((n) => n.parent === "users-console")).toEqual([]);

  await db
    .delete(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, owner.organizationId));
  await db
    .delete(schema.member)
    .where(eq(schema.member.userId, reader.response.user.id));
  await db
    .delete(schema.session)
    .where(eq(schema.session.userId, reader.response.user.id));
  await db
    .delete(schema.account)
    .where(eq(schema.account.userId, reader.response.user.id));
  await db
    .delete(schema.user)
    .where(eq(schema.user.id, reader.response.user.id));
  await owner.cleanUp();
});

/**
 * The same caller, once they are in a group.
 *
 * `member.role` is comma separated the moment somebody is in one —
 * `applyRoles` in the Users module writes it that way — so the role this
 * person holds is `"read-only,sales"`, not `"read-only"`. Nothing about what
 * they may do has changed: neither role grants `settings:update`, and every
 * Users console route still answers 403.
 *
 * The nav used to stop agreeing at exactly that point. It read `member.role`
 * as one role name, found neither a compiled role nor a stored row under the
 * whole comma-separated string, and fell through to "nothing to check
 * against, so the entry stays" — offering the entire sidebar to the people
 * most likely to have a tailored role, which is the same failure the custom
 * role lookup was added to fix.
 */
test("a caller in a group is still offered only what their roles allow", async () => {
  const server = (await import("./index")).default;

  const owner = await signedIn();

  for (const [role, permission] of [
    ["read-only", { settings: ["read"] }],
    ["sales", { crm: ["read", "create", "update"] }],
  ] as const) {
    await db.insert(schema.organizationRole).values({
      id: crypto.randomUUID(),
      organizationId: owner.organizationId,
      role,
      permission: JSON.stringify(permission),
    });
  }

  const readerEmail = `boot-grouped-${crypto.randomUUID().slice(0, 8)}@x.test`;
  const reader = await signUpAsOwner({
    email: readerEmail,
    password: "correct-horse-battery-staple",
    name: "In A Group",
  });
  const readerCookie = reader.headers.get("set-cookie");
  if (!readerCookie) throw new Error("sign-up returned no session cookie");
  const readerHeaders = new Headers({ cookie: readerCookie });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: owner.organizationId,
    userId: reader.response.user.id,
    // What `applyRoles` writes: their own role, then the group's.
    role: "read-only,sales",
    baseRole: "read-only",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: owner.organizationId },
    headers: readerHeaders,
  });

  const body = (await (
    await server.fetch(
      new Request("http://localhost/api/_meta", { headers: readerHeaders }),
    )
  ).json()) as { nav: { id: string; parent?: string }[] };

  // The group's own role really did arrive: the CRM is offered, which
  // `read-only` alone would not have been.
  expect(body.nav.find((n) => n.id === "crm")).toBeDefined();
  // And nothing either role withholds is.
  expect(body.nav.find((n) => n.id === "users-console")).toBeUndefined();
  expect(body.nav.filter((n) => n.parent === "users-console")).toEqual([]);

  await db
    .delete(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, owner.organizationId));
  await db
    .delete(schema.member)
    .where(eq(schema.member.userId, reader.response.user.id));
  await db
    .delete(schema.session)
    .where(eq(schema.session.userId, reader.response.user.id));
  await db
    .delete(schema.account)
    .where(eq(schema.account.userId, reader.response.user.id));
  await db
    .delete(schema.user)
    .where(eq(schema.user.id, reader.response.user.id));
  await owner.cleanUp();
});

/**
 * A researcher can find where to report something.
 *
 * RFC 9116. A scanner checks this path, procurement questionnaires ask whether
 * it exists, and a researcher who cannot find a contact address either gives up
 * or posts publicly — which is the outcome the file exists to prevent.
 *
 * Unauthenticated on purpose: the person who needs it does not have an account,
 * and requiring one would be the same as not having the file.
 */
test("security.txt says where to report a vulnerability, without a session", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(
    new Request("http://localhost/.well-known/security.txt"),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/plain");

  const body = await res.text();
  expect(body).toContain("Contact: mailto:security@sentrello.com");
  // The distinction a researcher needs: this instance belongs to a business,
  // the software belongs to us.
  expect(body).toContain("self-hosted instance");
});

/**
 * The AGPL's section 13 offer, which is the clause that separates this licence
 * from the GPL: somebody who interacts with the software over a network is
 * owed the corresponding source even though they never receive a copy.
 *
 * Tested for two things, and the first matters more. **It must answer without
 * a session** — a clause about people who are not signed in cannot be
 * satisfied behind a sign-in, and every other `/api/_` route on this host
 * requires one, so this is the exception and exceptions drift back.
 *
 * And it must be able to point somewhere other than our repository. A business
 * that has modified Sentrello and put it in front of its customers owes them
 * its own source; publishing ours discharges nothing on their behalf.
 */
test("the source offer answers anybody, and can name the operator's own repository", async () => {
  const server = (await import("./index")).default;

  const anonymous = await server.fetch(
    new Request("http://localhost/api/_source"),
  );
  expect(anonymous.status).toBe(200);
  const body = (await anonymous.json()) as {
    licence: string;
    source: string;
    modified: boolean;
  };
  expect(body.licence).toBe("AGPL-3.0-or-later");
  expect(body.source).toBe("https://github.com/Sentrello/Sentrello");
  // Unmodified until an operator says otherwise, which is the honest default
  // for an instance running the published image.
  expect(body.modified).toBe(false);

  process.env.SENTRELLO_SOURCE_URL = "https://git.example.test/their-fork";
  const theirs = await (
    await server.fetch(new Request("http://localhost/api/_source"))
  ).json();
  expect(theirs).toMatchObject({
    source: "https://git.example.test/their-fork",
    modified: true,
  });
  process.env.SENTRELLO_SOURCE_URL = undefined;
});

/**
 * Clickjacking, which nothing prevented.
 *
 * Every screen a business signs into could be framed by any site on the
 * internet. That is the whole attack: an invisible frame over a page somebody
 * wants you to click, and the click lands on "delete" or "pay" inside a session
 * the browser is already holding.
 *
 * The embedded form is checked in the same test rather than a separate one,
 * because the two facts only mean something together: the rule applies
 * everywhere *except* the one surface built to be used from another origin, and
 * a rule with a hole in it is worth testing at the hole.
 */
test("every response refuses to be framed, except the one meant to be embedded", async () => {
  const server = (await import("./index")).default;

  const guarded = await server.fetch(new Request("http://localhost/healthz"));
  expect(guarded.headers.get("x-frame-options")).toBe("DENY");
  expect(guarded.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  );
  // Set on everything, framing aside: nothing here is improved by a browser
  // guessing a content type, and a full URL in a referrer carries invoice and
  // contact ids to wherever a customer clicks next.
  expect(guarded.headers.get("x-content-type-options")).toBe("nosniff");
  expect(guarded.headers.get("referrer-policy")).toBe(
    "strict-origin-when-cross-origin",
  );

  // The exception, and the reason it exists: a form on somebody's public
  // website is used from another origin by design.
  const embed = await server.fetch(new Request("http://localhost/embed.js"));
  expect(embed.headers.get("x-frame-options")).toBeNull();
  expect(embed.headers.get("x-content-type-options")).toBe("nosniff");
});

/**
 * `/robots.txt` is a robots file, not the application.
 *
 * It used to fall through to the single-page app: a 200 of HTML, which a
 * crawler reads as *no robots.txt at all* and therefore as permission to index
 * everything an instance serves. Our own hosts were covered by an nginx header;
 * a customer on their own domain was not, and the first they would know is
 * their sign-in page in a search result.
 */
test("/robots.txt refuses crawlers rather than serving the app", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(
    new Request("http://localhost/robots.txt", {
      headers: { host: "app.example.test", "x-forwarded-proto": "https" },
    }),
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/plain");

  const body = await res.text();
  expect(body).not.toContain("<!doctype html>");
  expect(body).toContain("User-agent: *");
  expect(body).toContain("Disallow: /");
});

/**
 * Everything that is not published says so in a header, not only in a file.
 *
 * robots.txt can be overruled. A CDN may prepend its own — Cloudflare's does,
 * with `Allow: /` for every agent — and a crawler resolving that against our
 * `Disallow: /` takes the permissive one, because the specificity is equal and
 * Allow wins. Our own instance was crawlable for exactly that reason on the
 * day `/robots.txt` was written. A header travels with the response and
 * nothing prepends to it.
 */
test("an application path tells crawlers to leave it alone", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(new Request("http://localhost/contacts"));
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
});

/** Or a crawler cannot read the file that tells it what it may read. */
test("robots.txt itself is not marked noindex", async () => {
  const server = (await import("./index")).default;
  const res = await server.fetch(new Request("http://localhost/robots.txt"));
  expect(res.headers.get("x-robots-tag")).toBeNull();
});

/**
 * A published prefix keeps no noindex header.
 *
 * The half that matters commercially: getting this wrong does not break a
 * screen, it quietly takes a customer's storefront out of every search result
 * and nothing on any page says why.
 */
test("a path under a published prefix is left alone", async () => {
  const { addCrawlable, clearCrawlable } = await import(
    "@sentrello/module-sdk"
  );
  clearCrawlable();
  // A prefix nothing in the tree answers, so the header is the middleware's
  // own: the shop is loaded here and says what it likes about `/shop`.
  addCrawlable({ moduleId: "kiosk", prefix: "/kiosk" });
  const server = (await import("./index")).default;

  try {
    for (const path of ["/kiosk", "/kiosk/thing", "/kiosk/thing/detail"]) {
      const res = await server.fetch(new Request(`http://localhost${path}`));
      expect(res.headers.get("x-robots-tag")).toBeNull();
    }

    // A path that merely begins with the same letters is not the kiosk.
    const other = await server.fetch(new Request("http://localhost/kioskping"));
    expect(other.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  } finally {
    clearCrawlable();
  }
});

/**
 * And the parts of a published prefix that a module shut.
 *
 * This header exists because a CDN can prepend its own permissive robots.txt to
 * ours, so it has to agree with the file about every path. It did not: both
 * computed "under a published prefix" separately and only the file had ever
 * heard of an exclusion, so `/kiosk/orders/<token>` — a name, an address, order
 * lines and download links — was advertised as crawlable by the header while
 * robots.txt disallowed it. Tested through a real response, because a header is
 * a thing the middleware either sets or does not.
 */
test("a path a module shut inside its own prefix says noindex", async () => {
  const { addCrawlable, clearCrawlable } = await import(
    "@sentrello/module-sdk"
  );
  clearCrawlable();
  addCrawlable({
    moduleId: "kiosk",
    prefix: "/kiosk",
    closed: ["/kiosk/cart", "/kiosk/orders"],
  });
  const server = (await import("./index")).default;

  try {
    for (const path of [
      "/kiosk/cart",
      "/kiosk/orders",
      "/kiosk/orders/9f3c-not-a-real-token",
    ]) {
      const res = await server.fetch(new Request(`http://localhost${path}`));
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }

    // The front page itself, and a page under it, stay open — the point of the
    // exclusion is that it is narrower than the prefix, not instead of it.
    for (const path of ["/kiosk", "/kiosk/brass-kettle"]) {
      const res = await server.fetch(new Request(`http://localhost${path}`));
      expect(res.headers.get("x-robots-tag")).toBeNull();
    }
  } finally {
    clearCrawlable();
  }
});

/**
 * A module that did not start is reported everywhere somebody might be
 * looking: the health endpoint monitoring watches, and the meta answer the
 * shell draws its banner from. `pro-core` was dark for weeks, twice, while
 * only /healthz knew — reported is not the same as noticed, so the fault now
 * travels to the screen an administrator is actually on.
 */
test("a bundle that did not start reaches /healthz and the shell's meta", async () => {
  const server = (await import("./index")).default;

  // The list the boot filled, plus one: the fixture stands in for any of the
  // ways a bundle goes missing — import threw, dependency unmet, tables that
  // would not build — all of which land in this same list.
  failedBundles.push({ name: "pro-accounting", reason: "it broke, in a test" });
  const { headers, cleanUp } = await signedIn();
  try {
    const health = await server.fetch(new Request("http://localhost/healthz"));
    const reported = (await health.json()) as { modules_failed: string[] };
    expect(reported.modules_failed).toContain("pro-accounting");

    const meta = await server.fetch(
      new Request("http://localhost/api/_meta", { headers }),
    );
    const body = (await meta.json()) as { failed: string[] };
    // Names only — the reason stays behind the settings permission on
    // /api/modules/failed, where the updates screen reads it.
    expect(body.failed).toContain("pro-accounting");
    expect(JSON.stringify(body)).not.toContain("it broke, in a test");

    const reasons = await server.fetch(
      new Request("http://localhost/api/modules/failed", { headers }),
    );
    expect(reasons.status).toBe(200);
    expect(await reasons.json()).toEqual({
      failed: expect.arrayContaining([
        { name: "pro-accounting", reason: "it broke, in a test" },
      ]),
    });
  } finally {
    failedBundles.splice(
      failedBundles.findIndex((f) => f.name === "pro-accounting"),
      1,
    );
    await cleanUp();
  }
});

/** And a healthy instance's shell hears nothing at all. */
test("no failures means an empty list in the shell's meta", async () => {
  const server = (await import("./index")).default;
  const { headers, cleanUp } = await signedIn();
  try {
    const meta = await server.fetch(
      new Request("http://localhost/api/_meta", { headers }),
    );
    const body = (await meta.json()) as { failed: string[] };
    expect(body.failed).toEqual([]);
  } finally {
    await cleanUp();
  }
});

// --- a module that misbehaves ----------------------------------------------

/**
 * A module that throws on the way up must not take the instance with it.
 *
 * `register` runs at boot, in module scope, before the server listens. An
 * exception there is not one module missing — it is no application at all: no
 * sign-in, no invoicing, nothing, on a box nobody can shell into. The same
 * file already decided this for migrations ("a module whose schema failed must
 * not take the whole instance down"); registration is the same argument one
 * step earlier, and a bundle from another repository is exactly where a
 * surprise arrives.
 */
test("a module that throws while registering does not stop the others", () => {
  const app = new Hono<SentrelloEnv>();
  const angry = defineModule({
    id: "angry",
    register() {
      throw new Error("it broke, in a test");
    },
  });

  const { loaded, unmet } = loadModules(app, [angry, mod("crm", false)]);

  expect(loaded).toEqual(["crm"]);
  // And reported, because a module that is installed and absent is the
  // failure /healthz exists for.
  expect(unmet.map((f) => f.name)).toContain("angry");
});

/**
 * And it is tried once, not once per pass.
 *
 * The loop goes round again whenever anything else made progress, and a module
 * that is neither loaded nor remembered as broken is offered its `register`
 * every time — so a module that throws half way through would register its
 * first few routes once per pass.
 */
test("a module that throws is not asked again on the next pass", () => {
  let attempts = 0;
  const angry = defineModule({
    id: "angry",
    register() {
      attempts += 1;
      throw new Error("it broke, in a test");
    },
  });

  // `late` cannot load until `early` has, so the loop is guaranteed a second
  // pass after `angry` has already failed in the first.
  loadModules(new Hono<SentrelloEnv>(), [
    angry,
    mod("late", false, ["early"]),
    mod("early", false),
  ]);

  expect(attempts).toBe(1);
});

/**
 * And it leaves no door behind it.
 *
 * A module that registered its nav entry and then threw would put a sidebar
 * item on every screen pointing at a module that is not there — the "door onto
 * nothing" this repository has shipped twice by other means.
 */
test("a module that throws leaves no nav, permission or job behind", () => {
  const halfway = defineModule({
    id: "halfway",
    register(ctx) {
      ctx.registerNav({ id: "halfway", label: "Halfway" });
      ctx.registerPermission("halfway:read");
      ctx.registerJob({ name: "sweep", handler: async () => {} });
      throw new Error("it broke, in a test");
    },
  });

  const { nav, permissions, jobs } = loadModules(new Hono<SentrelloEnv>(), [
    halfway,
    mod("crm", false),
  ]);

  expect(nav.map((n) => n.id)).toEqual(["crm"]);
  expect(permissions).toEqual(["crm:read"]);
  expect(jobs).toEqual([]);
});

/**
 * Two modules claiming one id: the second is refused, and said so.
 *
 * It was refused already — the first one wins and the loop skips the rest —
 * but in silence, which is the half that matters. A renamed bundle left behind
 * by an installer, or a module that copied another's id, would take a paid
 * feature dark with nothing anywhere naming it.
 */
test("a second module with the same id is refused and reported", () => {
  const { loaded, unmet } = loadModules(new Hono<SentrelloEnv>(), [
    mod("crm", false),
    defineModule({
      id: "crm",
      register: (ctx) => ctx.app.get("/api/imposter", (c) => c.json({})),
    }),
  ]);

  expect(loaded).toEqual(["crm"]);
  expect(unmet.map((f) => f.name)).toContain("crm");
});

/**
 * Every registration point the host offers, and the SDK's own harness offers
 * the same ones.
 *
 * Eight of them arrived in one day, each optional on `ModuleContext` so that
 * test harnesses in four repositories keep compiling. That makes forgetting to
 * wire one up in the loader invisible: the module calls
 * `ctx.registerWhatever?.(…)`, nothing happens, and nothing says so. A typo in
 * the *name* is caught by the compiler, since `ModuleContext` has no such
 * property; a name that is right and a host that never provides it is not.
 *
 * So the two contexts are compared against each other. A ninth registration
 * point wired into one and not the other fails here.
 */
test("the loader and the SDK's harness offer the same registration points", () => {
  const keysFrom = (register: (m: SentrelloModule) => void): string[] => {
    let seen: string[] = [];
    register(
      defineModule({
        id: "keys",
        register(ctx) {
          seen = Object.keys(ctx).sort();
        },
      }),
    );
    return seen;
  };

  const fromHost = keysFrom((m) => loadModules(new Hono<SentrelloEnv>(), [m]));
  const fromHarness = keysFrom((m) => {
    registerForTest(m);
  });

  expect(fromHost).toEqual(fromHarness);
  // And a rename that emptied both would pass the comparison above.
  expect(fromHost).toContain("registerRetention");
  expect(fromHost.length).toBeGreaterThan(12);
});

/**
 * The loader starts every registry empty, not most of them.
 *
 * It clears eight and left three — search, crawlable surfaces and personal
 * data — to whichever test file remembered. Each of those outlives a load, so
 * a module that is no longer loaded goes on answering the search box,
 * goes on answering a subject access request, and goes on keeping its prefix
 * out of the `noindex` header this instance puts on everything unpublished.
 */
test("loading modules starts every registry from empty", () => {
  addSearchProvider({ moduleId: "gone", find: async () => [] });
  addCrawlable({ moduleId: "gone", prefix: "/gone" });
  addPersonalData({
    moduleId: "gone",
    id: "gone",
    label: "Gone",
    retention: "never",
    export: async () => [],
  });

  loadModules(new Hono<SentrelloEnv>(), [mod("crm", false)]);

  expect(searchProviders()).toEqual([]);
  expect(allCrawlable()).toEqual([]);
  expect(personalDataSources()).toEqual([]);
});

test("a page hung off another page is reported, not drawn", () => {
  /*
   * The panel draws no level below a page. One renders as nothing: the entry is
   * served by /api/_meta, passes its permission check, and has nowhere to
   * appear. The Newsletter shipped six that way — every settings tab hung off
   * the settings page — and nobody noticed, because that screen has its own
   * tabs and the URLs still resolved.
   *
   * Said at boot rather than asserted per module, because a test can only
   * cover the modules the repository holding it can load, and an instance
   * may run one somebody else wrote. This sees whatever actually
   * started, including a bundle somebody else wrote.
   */
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    loadModules(new Hono<SentrelloEnv>(), [
      defineModule({
        id: "deep",
        register(ctx) {
          ctx.registerNav({ id: "deep", label: "Deep" });
          ctx.registerNav({ id: "deep-page", label: "Page", parent: "deep" });
          ctx.registerNav({
            id: "deep-tab",
            label: "Tab",
            parent: "deep-page",
          });
        },
      }),
    ]);
  } finally {
    console.warn = warn;
  }

  const complaint = said.find((line) => line.includes("deep-tab"));
  expect(
    complaint,
    `nothing said deep-tab cannot be drawn; what was said: ${said.join(" | ")}`,
  ).toBeTruthy();
  expect(complaint).toContain("deep-page");
});

test("and an ordinary page is not reported", () => {
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    loadModules(new Hono<SentrelloEnv>(), [
      defineModule({
        id: "flat",
        register(ctx) {
          ctx.registerNav({ id: "flat", label: "Flat" });
          ctx.registerNav({ id: "flat-page", label: "Page", parent: "flat" });
        },
      }),
    ]);
  } finally {
    console.warn = warn;
  }
  expect(said.filter((l) => l.includes("hangs off"))).toEqual([]);
});

/**
 * A refusal keeps its status on the way out of the host, not only the harness.
 *
 * `createModuleApp`'s error handler reads `status` off any error and answers with
 * it, and its comment says "the host answers those with the status the error
 * names rather than 500". The host did not: it matched a list of classes, and
 * anything not on that list was a clean refusal in every test and a 500 in
 * production. A harness more forgiving than the host is the one direction
 * testing cannot catch.
 *
 * `/api/archive/plan` is the shortest way to show it. Ask it what a period holds
 * without naming which archive and `ArchiveError` — which has carried
 * `status = 400` since it was written — reached somebody as "something went
 * wrong", on a module every instance has.
 */
test("a domain error's own status reaches the client", async () => {
  const { headers, cleanUp } = await signedIn();
  const server = (await import("./index")).default;

  try {
    const res = await server.fetch(
      new Request("http://localhost/api/archive/plan?from=2019-01&to=2019-12", {
        headers,
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    // Its own words, and the choices, so somebody can fix the request.
    expect(body.error).toContain("which archive?");
    expect(body.error).toContain("activity");
    expect(body.error).not.toBe("something went wrong");
  } finally {
    await cleanUp();
  }
});

/**
 * And the period it asks about is still read strictly.
 *
 * The generic branch sits below every named one, so nothing it already answered
 * changes — this is the assertion that says so.
 */
test("a period it cannot read is still a 400 about the period", async () => {
  const { headers, cleanUp } = await signedIn();
  const server = (await import("./index")).default;

  try {
    const res = await server.fetch(
      new Request("http://localhost/api/archive/plan?from=nonsense", {
        headers,
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("period");
  } finally {
    await cleanUp();
  }
});

/**
 * The business's province, so a box reads a number the way Quebec writes one.
 *
 * The country alone made every Canadian business `en-CA`: on Quebec books
 * "1 234,56" was refused and the QST typed as "9,975" was a rate of 9975%.
 */
test("/api/_meta names the business's province beside its country", async () => {
  const server = (await import("./index")).default;
  const { headers, organizationId, cleanUp } = await signedIn();
  const place = async () => {
    const res = await server.fetch(
      new Request("http://localhost/api/_meta", { headers }),
    );
    const body = (await res.json()) as {
      countryCode?: string;
      region?: string;
    };
    return [body.countryCode, body.region];
  };
  try {
    expect((await place())[1]).toBe("");
    await db
      .update(schema.organizations)
      .set({ countryCode: "CA", region: "QC" })
      .where(eq(schema.organizations.id, organizationId));
    expect(await place()).toEqual(["CA", "QC"]);
  } finally {
    await cleanUp();
  }
});

/**
 * Where the business keeps its days, so a date box opens on its today.
 *
 * Without it every screen defaulted to the UTC day — tomorrow every American
 * evening. A zone the runtime cannot resolve is sent as nothing, which the
 * browser reads as UTC, as the server does.
 */
test("/api/_meta names the business's timezone", async () => {
  const server = (await import("./index")).default;
  const { headers, organizationId, cleanUp } = await signedIn();
  const zone = async () => {
    const res = await server.fetch(
      new Request("http://localhost/api/_meta", { headers }),
    );
    return ((await res.json()) as { timezone?: string }).timezone;
  };
  try {
    await db
      .update(schema.organizations)
      .set({ timezone: "America/New_York" })
      .where(eq(schema.organizations.id, organizationId));
    expect(await zone()).toBe("America/New_York");

    await db
      .update(schema.organizations)
      .set({ timezone: "Mars/Olympus_Mons" })
      .where(eq(schema.organizations.id, organizationId));
    expect(await zone()).toBe("");
  } finally {
    await cleanUp();
  }
});
