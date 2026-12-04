import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import docs from "./index";
import { docPages, docSites, docVersions } from "./schema";
import { resolve, search, siteFor } from "./site";

/**
 * Searching a documentation site, which had no test at all.
 *
 * It was rewritten on 3 October — the ranking vector is a stored generated
 * column with a GIN index now, instead of an expression built three times in
 * one statement and run over every page's body on every keystroke — and
 * nothing in the suite would have noticed if the rewrite had changed an
 * answer. Fourteen files and a hundred and seventy tests, none of them about
 * the thing a reader uses most.
 *
 * What has to hold: the right pages come back, the pages that are not public
 * do not, the weights still mean a title counts for more than a body, and a
 * page with no description is still findable — one NULL in a concatenated
 * tsvector makes the whole vector NULL, which would be a page that exists and
 * can never be found.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(docs);

let orgId: string;
let headers: Headers;
let hostname: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
  );

  const signUp = await signUpAsOwner({
    email: `docssearch-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `DocsSearch ${suffix}`, slug: `docssearch-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  hostname = `handbook-${suffix}.example`;
  const [site] = await db
    .insert(docSites)
    .values({
      organizationId: orgId,
      title: "Handbook",
      basePath: "/docs",
      hostname,
    })
    .returning();
  if (!site) throw new Error("no site");

  const [current] = await db
    .insert(docVersions)
    .values({
      organizationId: orgId,
      siteId: site.id,
      label: "Current",
      slug: "",
      isDefault: true,
      isCurrent: true,
    })
    .returning();
  if (!current) throw new Error("no version");

  await db.insert(docPages).values([
    {
      organizationId: orgId,
      siteId: site.id,
      versionId: current.id,
      title: "Backups",
      slug: "backups",
      description: "How a nightly backup is taken and restored.",
      body: "A backup runs every night. Restoring one is a single command.",
    },
    {
      // No description at all, and the word only in the body. This is the
      // page a NULL in the vector would hide.
      organizationId: orgId,
      siteId: site.id,
      versionId: current.id,
      title: "Installing",
      slug: "installing",
      body: "Point the installer at a fresh host. It writes a backup timer.",
    },
    {
      organizationId: orgId,
      siteId: site.id,
      versionId: current.id,
      title: "Draft about backups",
      slug: "draft-backups",
      body: "Backups, backups, backups.",
      draft: true,
    },
    {
      organizationId: orgId,
      siteId: site.id,
      versionId: current.id,
      title: "Unlisted about backups",
      slug: "unlisted-backups",
      body: "Backups, backups, backups.",
      unlisted: true,
    },
  ]);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

/** The site and version a public reader of this hostname would get. */
async function published() {
  const site = await siteFor(orgId, hostname);
  if (!site) throw new Error("the site is not published on that hostname");
  const resolved = await resolve(site, null, null);
  if (!resolved) throw new Error("no version resolved");
  return resolved;
}

test("a reader finds the page, and never a draft or an unlisted one", async () => {
  const found = await search(await published(), "backups");
  const slugs = found.map((r) => r.href);

  expect(found.length).toBeGreaterThan(0);
  expect(slugs.some((href) => href.includes("backups"))).toBe(true);
  expect(slugs.some((href) => href.includes("draft-backups"))).toBe(false);
  expect(slugs.some((href) => href.includes("unlisted-backups"))).toBe(false);
});

/**
 * The weights, which are the whole reason the vector is three `setweight`
 * calls rather than one `to_tsvector`.
 *
 * "Backups" is this page's title and the other's body, so the titled one has
 * to come first. Written as an ordering rather than a score: the numbers are
 * Postgres's business and the order is the product's.
 */
test("a title counts for more than a body", async () => {
  const found = await search(await published(), "backups");
  const titled = found.findIndex((r) => r.href.includes("/backups"));
  const bodied = found.findIndex((r) => r.href.includes("/installing"));

  expect(titled).toBeGreaterThanOrEqual(0);
  expect(bodied).toBeGreaterThanOrEqual(0);
  expect(titled).toBeLessThan(bodied);
});

test("a page with no description is still findable", async () => {
  const found = await search(await published(), "installer");
  expect(found.map((r) => r.href).some((h) => h.includes("installing"))).toBe(
    true,
  );
});

/**
 * And the vector is the stored one, read from the source.
 *
 * The first version of this test ran `explain` over a statement it wrote
 * itself — `where search @@ websearch_to_tsquery(...)` — and passed with the
 * rewrite deliberately reverted, because it was explaining Postgres rather
 * than anything this module builds. A test that cannot fail is the bug it was
 * written to prevent.
 *
 * So the question is asked of the file: the search must not build a tsvector,
 * because building one is what it stopped doing. Crude, and it is the half
 * that regresses — somebody adding a weight or a field will reach for the
 * inline expression, and the column is where that belongs now.
 */
test("the search reads the stored column rather than building a vector", () => {
  const source = readFileSync(`${import.meta.dir}/site.ts`, "utf8");
  const inSearch = source.slice(
    source.indexOf("export async function search("),
  );

  expect(inSearch).toContain("docPages.search");
  expect(inSearch).not.toContain("setweight(");
});

/** Nothing to search for is not an error, and not every page either. */
test("a query too short to mean anything returns nothing", async () => {
  expect(await search(await published(), "a")).toEqual([]);
  expect(await search(await published(), "   ")).toEqual([]);
});
