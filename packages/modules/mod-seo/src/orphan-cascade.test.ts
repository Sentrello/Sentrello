import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { auditIssues, audits, projects } from "./schema";

/** The row an insert just made: `.returning()` is typed as a list of them. */
function only<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("an insert returned no row");
  return row;
}
/**
 * What a closed business leaves behind.
 *
 * `audit_issues` carries no `organization_id` — an issue belongs to the
 * audit, the audit belongs to the business — so the sweep that keyed every
 * business table to `organizations` on 2026-09-27 went past it. With no key
 * to the audit either, closing a business deleted the crawls and left every
 * finding: thousands of rows for a site nobody has, reachable by nothing.
 *
 * Deleted straight from the table, never through the retention job. That job
 * removes the issues by hand before it removes the audit, and that tidying is
 * what hid this.
 */

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );
});

const orgIds = new Set<string>();

afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeAudit() {
  const organizationId = crypto.randomUUID();
  await makeOrganization(organizationId);
  orgIds.add(organizationId);

  const project = only(
    await db
      .insert(projects)
      .values({
        organizationId,
        name: "Site",
        domain: `${organizationId}.test`,
      })
      .returning(),
  );
  const audit = only(
    await db
      .insert(audits)
      .values({ organizationId, projectId: project.id })
      .returning(),
  );
  await db.insert(auditIssues).values({
    auditId: audit.id,
    url: "https://acme.test/about",
    code: "broken-link",
    severity: "error",
  });

  return { organizationId, audit };
}

const issuesFor = async (auditId: string) =>
  (await db.select().from(auditIssues).where(eq(auditIssues.auditId, auditId)))
    .length;

test("deleting a crawl takes its findings", async () => {
  const { audit } = await makeAudit();
  expect(await issuesFor(audit.id)).toBe(1);

  await db.delete(audits).where(eq(audits.id, audit.id));

  expect(await issuesFor(audit.id)).toBe(0);
});

test("closing a business leaves no findings behind", async () => {
  const { organizationId, audit } = await makeAudit();

  // Two levels of cascade, and no route in the way: organization to audit to
  // issue.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));

  expect(await issuesFor(audit.id)).toBe(0);
});
