import { afterAll, beforeAll, expect, test } from "bun:test";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  allSummaries,
  clearSummaries,
  registerForTest,
} from "@sentrello/module-sdk";
import docs from "../modules/mod-docs/src/index";
import documents from "../modules/mod-documents/src/index";
import links from "../modules/mod-links/src/index";
import newsletter from "../modules/mod-newsletter/src/index";
import scheduling from "../modules/mod-scheduling/src/index";
import seo from "../modules/mod-seo/src/index";
import shop from "../modules/mod-shop/src/index";
import subscriptions from "../modules/mod-subscriptions/src/index";

/**
 * Every module's panel on the dashboard.
 *
 * The dashboard cannot name a module it does not import, so it draws
 * whatever registered a summary — and a module that registers none is simply
 * absent from the screen a business opens every morning. That absence is
 * invisible: nothing errors, the dashboard looks complete, and the module's
 * own screens are fine.
 *
 * What is checked here is that each panel answers at all, on a business with
 * no data. A figure loader that throws on an empty organization takes the
 * whole dashboard down for a new instance — which is the only kind of
 * instance that has an empty organization.
 */
const navIds = new Set<string>();
clearSummaries();
for (const module of [
  shop,
  subscriptions,
  scheduling,
  newsletter,
  seo,
  documents,
  docs,
  links,
]) {
  registerForTest(module, undefined, undefined, {
    registerNav: (entry: { id: string }) => {
      navIds.add(entry.id);
    },
  });
}

const EXPECTED = [
  "shop",
  "subscriptions",
  "scheduling",
  "newsletter",
  "seo",
  "documents",
  "docs",
  "links",
];

/**
 * Organizations this file makes, so they cannot outlive it.
 *
 * Not tidiness. The public pages refuse to serve when an instance holds more
 * than one organization, so a single stray row fails tests in files that
 * never touched it — sixty-nine of them, the first time this was got wrong.
 */
const made: string[] = [];

afterAll(async () => {
  await dropOrganization(...made);
});

beforeAll(async () => {
  for (const [pkg, table] of [
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    ["mod-subscriptions", "__drizzle_migrations_subscriptions"],
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["mod-newsletter", "__drizzle_migrations_newsletter"],
    ["mod-seo", "__drizzle_migrations_mod_seo"],
    ["mod-documents", "__drizzle_migrations_documents"],
    ["mod-docs", "__drizzle_migrations_docs"],
    ["mod-links", "__drizzle_migrations_pro_links"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${pkg}/drizzle`,
      table,
    );
  }
});

test("every module in this repository puts a panel on the dashboard", () => {
  const registered = allSummaries().map((s) => s.moduleId);
  const missing = EXPECTED.filter((id) => !registered.includes(id));
  expect(missing, `no dashboard panel: ${missing.join(", ")}`).toEqual([]);
});

test("a panel opens a page its own module registers", () => {
  for (const summary of allSummaries()) {
    expect(
      navIds.has(summary.opens ?? ""),
      `${summary.moduleId} opens ${summary.opens}, which is not a page it registers`,
    ).toBe(true);
  }
});

/**
 * A new instance is the one place every one of these runs against nothing,
 * and it is also the first thing anybody sees.
 */
test("every panel answers on a business with no data", async () => {
  /*
   * A real, empty organization rather than a made-up id. Scheduling's panel
   * writes a settings row as it reads, which is how 1,615 orphaned
   * `scheduling_settings` came to exist; since 2026-09-27 the column has a
   * foreign key and that write fails rather than quietly stranding a row.
   */
  const fresh = await makeOrganization(
    `org-summary-${crypto.randomUUID().slice(0, 8)}`,
  );
  made.push(fresh);
  for (const summary of allSummaries()) {
    /*
     * Named, because the failure this catches arrives from the driver with
     * no idea which module asked. A raw `sql` template given a `Date` throws
     * "Received an instance of Date" out of postgres.js, and the stack is
     * entirely inside Drizzle.
     */
    const figures = await summary.load(fresh).catch((error: unknown) => {
      throw new Error(
        `${summary.moduleId}'s panel threw on an empty business: ${String(error).slice(0, 200)}`,
      );
    });
    expect(
      figures.length,
      `${summary.moduleId} returned no figures`,
    ).toBeGreaterThan(0);
    for (const figure of figures) {
      expect(
        figure.label,
        `${summary.moduleId} has an unlabelled figure`,
      ).toBeTruthy();
      /*
       * A counted or monetary figure must be zero, not null, not NaN and not
       * a dash — those are what a `sum` over no rows returns when nobody has
       * coalesced it, and they reach the browser as a panel that reads
       * broken. A figure that is text by nature says so and only has to say
       * something.
       */
      if (typeof figure.value === "string") {
        expect(
          figure.value.trim(),
          `${summary.moduleId}/${figure.label} is an empty string`,
        ).not.toBe("");
      } else {
        expect(
          figure.value,
          `${summary.moduleId}/${figure.label} is not zero on an empty business`,
        ).toBe(0);
      }
    }
  }
});
