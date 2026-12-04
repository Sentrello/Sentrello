import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import seo from "./index";
import { projects, reports } from "./schema";

/**
 * Guessing at a shared report's address is counted.
 *
 * Every guess read every shared report on the instance — the whole report,
 * keywords and all — to compare tokens in constant time, and nothing counted
 * the guesses. The comparison stays; the reading is narrowed to the tokens and
 * a caller who keeps missing is cut off. Found 10 October 2026.
 */

const app = registerForTest(seo);
const orgId = `shared-report-${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );
  await makeOrganization(orgId);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

test("guessing at shared report links is cut off", async () => {
  resetRateLimits();
  let refused = 0;
  for (let i = 0; i < 70; i += 1) {
    const res = await app.request(
      `http://localhost/seo-report/${"q".repeat(30)}${i}`,
    );
    if (res.status === 429) refused += 1;
  }
  expect(refused).toBeGreaterThan(0);
  resetRateLimits();
});

/*
 * Archiving a client's site is how a business says it no longer works on it,
 * and the link it once sent that client went on showing the figures to
 * whoever it had been forwarded to.
 */
test("a report on a project archived since is no longer served", async () => {
  resetRateLimits();
  const [project] = await db
    .insert(projects)
    .values({ organizationId: orgId, name: "Client", domain: "client.test" })
    .returning();
  if (!project) throw new Error("could not create the project");
  const shareToken = crypto.randomUUID().replaceAll("-", "");
  await db.insert(reports).values({
    organizationId: orgId,
    projectId: project.id,
    title: "September",
    fromDate: new Date("2026-09-01T00:00:00Z"),
    toDate: new Date("2026-09-30T00:00:00Z"),
    shareToken,
  });
  const open = () => app.request(`http://localhost/seo-report/${shareToken}`);
  expect((await open()).status).toBe(200);

  await db
    .update(projects)
    .set({ archivedAt: new Date() })
    .where(eq(projects.id, project.id));
  expect((await open()).status, "an archived project's report was served").toBe(
    404,
  );
});
