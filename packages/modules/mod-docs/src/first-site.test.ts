import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import docs from "./index";
import { docLocales, docPages, docSites, docVersions } from "./schema";

/**
 * Somebody who has just turned this on can make a documentation site.
 *
 * They could not. Every door needed a `doc_sites` row to already exist:
 * `PUT /api/docs/site` answered "no documentation site yet", so did
 * `PUT /api/docs/connection`, and `POST /api/docs/sync` answered "no repository
 * is connected" — while the screen's own empty state said *Connect a repository
 * on the Settings page and sync once*, which is the door that refuses. Nothing
 * in the module, in a migration, or in any seed ever inserted the first row.
 *
 * It went unseen because every test in this package inserts that row by hand in
 * its `beforeAll`, which is the shape worth remembering: **a fixture that builds
 * what the product cannot is a fixture that hides the gap.** The sibling file's
 * own header describes fixing the site's *settings* for exactly this reason and
 * stops one step short of its creation.
 *
 * So this file starts from nothing, the way a customer does.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `docsfirst-${suffix}@x.test`;
const app = registerForTest(docs);

let headers: Headers;
let orgId: string;
let second = "";

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `First ${suffix}`, slug: `docsfirst-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  // Deliberately no site, no version, no locale. That is the whole point.
});

afterAll(async () => {
  for (const org of [orgId, second].filter(Boolean)) {
    for (const t of [docPages, docLocales, docVersions, docSites]) {
      await db.delete(t).where(eq(t.organizationId, org));
    }
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
});

test("an instance with the module and no site starts with nothing", async () => {
  const res = await req("/api/docs/site");
  expect(res.status).toBe(200);
  expect(((await res.json()) as { site: unknown }).site).toBeNull();
});

test("naming a site is how one comes into existence", async () => {
  const res = await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ title: "The Barker Pawski Handbook" }),
  });
  expect(res.status).toBe(200);

  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.organizationId, orgId));
  expect(site?.title).toBe("The Barker Pawski Handbook");
  // The address a reader uses, which every published route is built from.
  expect(site?.basePath).toBe("/docs");
  /*
   * And not indexable until its owner says so. A site that invites crawlers the
   * moment it is named is a site published by accident, and the one thing a
   * business cannot take back is a page that has been indexed.
   */
  expect(site?.indexable).toBe(false);
});

test("and it is usable, not just present", async () => {
  /*
   * A row on its own is a site that can hold no page: `sourcesFor` pairs every
   * version with every locale, and a site with neither syncs nothing. So naming
   * one creates the default version and the default language with it — the same
   * three rows every test in this package was writing by hand.
   */
  const [version] = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.organizationId, orgId));
  expect(version?.isDefault).toBe(true);
  expect(version?.isCurrent).toBe(true);
  // An empty slug, so the default version's pages sit at the site root rather
  // than under a version name nobody chose.
  expect(version?.slug).toBe("");

  const [locale] = await db
    .select()
    .from(docLocales)
    .where(eq(docLocales.organizationId, orgId));
  expect(locale?.isDefault).toBe(true);
  expect(locale?.code).toBe("en");
});

/**
 * And the door the screen actually points at works from nothing too.
 *
 * The empty state says *Connect a repository on the Settings page and sync
 * once*. On a new instance that door answered 404, so the one instruction the
 * product gives was impossible to follow. Its own organization, because the
 * tests above have already made a site and this has to start from none.
 */
test("connecting a repository first also makes the site", async () => {
  const other = await auth.api.createOrganization({
    body: { name: `Second ${suffix}`, slug: `docssecond-${suffix}` },
    headers,
  });
  if (!other) throw new Error("could not create the second organization");
  second = other.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: second },
    headers,
  });

  expect(
    await db.select().from(docSites).where(eq(docSites.organizationId, second)),
  ).toHaveLength(0);

  const res = await req("/api/docs/connection", {
    method: "PUT",
    body: JSON.stringify({ repository: "acme/handbook" }),
  });
  expect(res.status).toBe(200);

  const [site] = await db
    .select()
    .from(docSites)
    .where(eq(docSites.organizationId, second));
  expect(site?.repository).toBe("acme/handbook");
  // Usable, not merely present — the same three rows as the other door.
  expect(
    await db
      .select()
      .from(docVersions)
      .where(eq(docVersions.organizationId, second)),
  ).toHaveLength(1);

  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

test("naming it twice does not make a second site", async () => {
  await req("/api/docs/site", {
    method: "PUT",
    body: JSON.stringify({ title: "Renamed" }),
  });
  const rows = await db
    .select()
    .from(docSites)
    .where(eq(docSites.organizationId, orgId));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.title).toBe("Renamed");
  // And no second default version or language either.
  expect(
    await db
      .select()
      .from(docVersions)
      .where(eq(docVersions.organizationId, orgId)),
  ).toHaveLength(1);
});
