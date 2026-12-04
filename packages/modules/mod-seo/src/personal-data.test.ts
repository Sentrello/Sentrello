import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { personalDataSources, registerForTest } from "@sentrello/module-sdk";
import seo from "./index";
import { projects } from "./schema";

/**
 * Whose address is this?
 *
 * A subject access request arrives as an address, and this module turned it
 * into a contact by comparing the primary column alone. A client with a second
 * address — or one whose duplicate record was merged away, which turns their
 * old primary into a secondary — was told the business held nothing about
 * them, which is a wrong answer to a question with a statutory deadline on it.
 */

registerForTest(seo);
const source = personalDataSources().find((s) => s.id === "seo");
if (!source) throw new Error("the seo personal data source did not register");

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );
});

const orgIds = new Set<string>();

/**
 * A real, empty organization for one test.
 *
 * A bare random id did until 2026-09-27, when `seo.projects` and `contacts`
 * gained a foreign key to `organizations`.
 */
async function track(id = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  orgIds.add(id);
  return id;
}

afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeClient(
  organizationId: string,
  primary: string,
  secondary: string,
) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId,
      name: "Agency Client",
      email: primary,
      emails: [{ label: "merged", value: secondary }],
      kind: "customer",
    })
    .returning();
  if (!contact) throw new Error("contact insert returned no row");
  await db.insert(projects).values({
    organizationId,
    name: `Work for ${primary}`,
    domain: `${organizationId.slice(0, 8)}.example.test`,
    contactId: contact.id,
  });
  return contact;
}

test("a request from a client's second address is still that client's", async () => {
  const org = await track();
  await makeClient(
    org,
    `client-${org}@example.test`,
    `client-second-${org}@example.test`,
  );

  const found = await source.export(org, {
    email: `Client-Second-${org}@Example.Test`,
  });
  expect(found.map((r) => r.kind)).toContain("SEO project");
});

test("a request matching nobody says so, and never reads another business's client", async () => {
  const theirs = await track();
  const ours = await track();
  await makeClient(
    theirs,
    `other-${theirs}@example.test`,
    `other-second-${theirs}@example.test`,
  );

  expect(
    await source.export(ours, { email: `other-second-${theirs}@example.test` }),
  ).toEqual([]);
  expect(
    await source.export(ours, { email: `nobody-${ours}@example.test` }),
  ).toEqual([]);
});
