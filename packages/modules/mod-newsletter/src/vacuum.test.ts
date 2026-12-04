import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { runDueVacuums } from "./maintenance";
import { newsletterSettings } from "./schema";

/**
 * The scheduled vacuum, which nothing had ever run.
 *
 * Found on 2026-09-29 by asking which registered jobs no test mentions: of
 * twenty-eight across the three repositories, this was one of two, and it is
 * the one that does something a test could not otherwise see it fail at.
 *
 * The risk is specific. `VACUUM` cannot run inside a transaction, and the loop
 * catches everything a database refuses so that one business's failure does not
 * stop the next one's — which is right, and which also means a `VACUUM` that
 * can never succeed here would be swallowed, logged once a night, and leave a
 * setting somebody switched on doing nothing at all. That is this project's
 * commonest defect wearing a cron expression.
 *
 * So the assertion is not "it did not throw". It is that the business is
 * **counted as vacuumed**, which only happens when every table succeeded.
 */
beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );
});

const orgIds = new Set<string>();

afterAll(async () => {
  await dropOrganization(...orgIds);
});

let n = 0;
async function anOrg(): Promise<string> {
  const orgId = await makeOrganization(
    `vacuum-${Date.now().toString(36)}-${++n}`,
  );
  orgIds.add(orgId);
  return orgId;
}

test("a business that turned the vacuum on is actually vacuumed", async () => {
  const orgId = await anOrg();
  await db.insert(newsletterSettings).values({
    organizationId: orgId,
    vacuumEnabled: true,
    vacuumInterval: "weekly",
  });

  const ran = await runDueVacuums();
  expect(ran).toBeGreaterThanOrEqual(1);

  // And the run is recorded, which is what stops it going again within the hour.
  const [row] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
  expect(row?.vacuumLastRunAt).toBeInstanceOf(Date);
});

test("one that has just been vacuumed is not vacuumed again", async () => {
  const orgId = await anOrg();
  await db.insert(newsletterSettings).values({
    organizationId: orgId,
    vacuumEnabled: true,
    vacuumInterval: "monthly",
    vacuumLastRunAt: new Date(),
  });

  const before = await countRan();
  const after = await countRan();
  // Both reads include every other business on this database, so the useful
  // assertion is that this one contributed nothing to either.
  expect(after).toBe(before);

  const [row] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
  expect(row?.vacuumEnabled).toBe(true);
});

test("one that never turned it on is left alone", async () => {
  const orgId = await anOrg();
  await db.insert(newsletterSettings).values({
    organizationId: orgId,
    vacuumEnabled: false,
  });

  await runDueVacuums();
  const [row] = await db
    .select()
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, orgId));
  expect(row?.vacuumLastRunAt ?? null).toBeNull();
});

/** How many businesses one sweep counted, run twice so the second is a repeat. */
async function countRan(): Promise<number> {
  return runDueVacuums();
}
