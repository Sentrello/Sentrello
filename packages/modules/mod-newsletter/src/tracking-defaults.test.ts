import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { newsletterSettings } from "./schema";
import { settingsFor } from "./sending";

/**
 * What an instance counts before anybody has chosen anything.
 *
 * `settingsFor()` inserts a bare row and lets the column defaults decide, so
 * these three defaults *are* the product's privacy position for every
 * business that never opens the Privacy tab — which is most of them.
 *
 * Totals on: an open rate is what makes the next campaign better, and a
 * business that has to find a switch before it learns anything never finds
 * it. Identity off: a row naming which subscriber opened which campaign is a
 * record about a person, not a measurement, and that is the business's call
 * to make. It defaulted on, and the module's own privacy note said the
 * opposite.
 */
const orgId = `nl-defaults-${crypto.randomUUID()}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );
  // `newsletter.settings` names an organization and, since 2026-09-27, has to
  // mean one that exists.
  await makeOrganization(orgId);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

test("a business that has chosen nothing counts without naming anybody", async () => {
  const settings = await settingsFor(orgId);

  expect(settings.trackViews).toBe(true);
  expect(settings.trackClicks).toBe(true);
  expect(settings.identifyTracking).toBe(false);
});
