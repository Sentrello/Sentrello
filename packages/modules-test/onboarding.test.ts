import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  allOnboarding,
  clearOnboarding,
  registerForTest,
} from "@sentrello/module-sdk";
import docs from "../modules/mod-docs/src/index";
import documents from "../modules/mod-documents/src/index";
import links from "../modules/mod-links/src/index";
import newsletter from "../modules/mod-newsletter/src/index";
import scheduling from "../modules/mod-scheduling/src/index";
import seo from "../modules/mod-seo/src/index";
import shop from "../modules/mod-shop/src/index";
import {
  shopProducts,
  shopRegions,
  shopSettings,
} from "../modules/mod-shop/src/schema";
import subscriptions from "../modules/mod-subscriptions/src/index";

/**
 * The checklist a business sees the morning after it buys a module.
 *
 * The mechanism is old and almost nothing used it: a module arrived switched
 * on and empty, with every screen working perfectly on no data. What is
 * pinned here is the half that rots — the `done` predicates read tables
 * directly, so a renamed column leaves a step that answers "already done" on
 * a business that has done nothing, and a checklist that ticks itself is read
 * once and never again.
 */
/**
 * Registered with their nav collected, so a step's `opens` can be checked
 * against the pages that module actually has rather than against a list
 * retyped here. A checklist item that opens nothing is the one thing a
 * checklist must not do, and it looks exactly like one that works.
 */
const navIds = new Set<string>();
clearOnboarding();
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

const orgId = `org-onboarding-${crypto.randomUUID().slice(0, 8)}`;
/** Organizations a single test makes, so `afterAll` can take them away. */
const freshOrgs: string[] = [];

/** Every module in this repository that says how to get started. */
const GUIDES = [
  "shop",
  "subscriptions",
  "scheduling",
  "newsletter",
  "seo",
  "documents",
  "docs",
  "links",
];

beforeAll(async () => {
  /*
   * Each module owns a schema of its own, and this file writes to the Shop's
   * tables directly rather than through its routes.
   *
   * The migration-table names are each package's own, not a name invented
   * here. Guessing one is how a suite ends up applying a module's migrations
   * a second time: the record of what has run is kept in that table, so a
   * different name means an empty history and `CREATE SCHEMA` against a
   * schema that already exists.
   */
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-subscriptions/drizzle`,
    "__drizzle_migrations_subscriptions",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-scheduling/drizzle`,
    "__drizzle_migrations_scheduling",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-newsletter/drizzle`,
    "__drizzle_migrations_newsletter",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-seo/drizzle`,
    "__drizzle_migrations_mod_seo",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-documents/drizzle`,
    "__drizzle_migrations_documents",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-docs/drizzle`,
    "__drizzle_migrations_docs",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../modules/mod-links/drizzle`,
    "__drizzle_migrations_pro_links",
  );
  // The shop rows below name this organization, and since 2026-09-27 that
  // has to be an organization that exists.
  await makeOrganization(orgId);
});

const guide = (id: string) => {
  const found = allOnboarding().find((g) => g.id === id);
  if (!found) throw new Error(`${id} registered no onboarding guide`);
  return found;
};

const step = (guideId: string, stepId: string) => {
  const found = guide(guideId).steps.find((s) => s.id === stepId);
  if (!found?.done) throw new Error(`no step ${stepId} that can answer`);
  return found.done;
};

afterAll(async () => {
  await dropOrganization(orgId, ...freshOrgs);
});

test("every guide has steps, and every step can be asked and opened", () => {
  for (const id of GUIDES) {
    const steps = guide(id).steps;
    expect(steps.length, `${id} has no steps`).toBeGreaterThan(0);
    for (const s of steps) {
      // A step with no `done` is never shown as finished, which on a list of
      // four means one that can never be completed.
      expect(typeof s.done, `${id}/${s.id} cannot answer`).toBe("function");
      expect(
        navIds.has(s.opens ?? ""),
        `${id}/${s.id} opens ${s.opens}, which is not a page this module registers`,
      ).toBe(true);
    }
  }
});

test("on an empty business, nothing claims to be done", async () => {
  for (const id of GUIDES) {
    for (const s of guide(id).steps) {
      expect(await s.done?.(orgId), `${id}/${s.id} claimed done`).toBe(false);
    }
  }
});

/**
 * The settings row exists long before it is filled in.
 *
 * A step that only asked whether the row was there would tick the moment
 * anybody opened the Shop's settings screen, which is the easiest way for a
 * checklist to become a lie.
 */
test("an empty settings row is not a named shop", async () => {
  await db.insert(shopSettings).values({ organizationId: orgId });
  expect(await step("shop", "shop-named")(orgId)).toBe(false);
  expect(await step("shop", "allowed-site")(orgId)).toBe(false);

  await db
    .update(shopSettings)
    .set({ name: "Barker Pawski" })
    .where(eq(shopSettings.organizationId, orgId));
  expect(await step("shop", "shop-named")(orgId)).toBe(true);
  // Naming the shop is not naming the storefront's domain.
  expect(await step("shop", "allowed-site")(orgId)).toBe(false);

  await db
    .update(shopSettings)
    .set({ allowedOrigins: ["https://acme.example"] })
    .where(eq(shopSettings.organizationId, orgId));
  expect(await step("shop", "allowed-site")(orgId)).toBe(true);
});

test("a product and a delivery region tick their own steps", async () => {
  expect(await step("shop", "first-product")(orgId)).toBe(false);
  await db
    .insert(shopProducts)
    .values({ organizationId: orgId, name: "A jumper", slug: `j-${orgId}` });
  expect(await step("shop", "first-product")(orgId)).toBe(true);

  expect(await step("shop", "where-you-deliver")(orgId)).toBe(false);
  await db
    .insert(shopRegions)
    .values({ organizationId: orgId, name: "United Kingdom", currency: "GBP" });
  expect(await step("shop", "where-you-deliver")(orgId)).toBe(true);
});

test("a step counts its own business only", async () => {
  const fresh = await makeOrganization(
    `org-fresh-${crypto.randomUUID().slice(0, 8)}`,
  );
  freshOrgs.push(fresh);
  for (const s of guide("shop").steps) {
    expect(await s.done?.(fresh), `shop/${s.id} read another business`).toBe(
      false,
    );
  }
});
