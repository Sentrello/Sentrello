import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import docs from "./index";
import { docPages, docSites, docVersions } from "./schema";

/**
 * The pages list's contract, exercised as a route.
 *
 * Search, the version filter, sorting and paging are decided by the endpoint
 * now, with a `total` beside the rows. The default order stays the sidebar's
 * own — "did my page land where I put it" is the question the screen asks —
 * and a caller that never asks for a page still gets every row.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(docs);

let headers: Headers;
let orgId: string;
let nextVersionId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
  );

  const signUp = await signUpAsOwner({
    email: `docslists-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Docs ${suffix}`, slug: `docslists-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [site] = await db
    .insert(docSites)
    .values({ organizationId: orgId, title: "Handbook", basePath: "/docs" })
    .returning();
  if (!site) throw new Error("no site");

  const [current, next] = await db
    .insert(docVersions)
    .values([
      {
        organizationId: orgId,
        siteId: site.id,
        label: "Current",
        slug: "",
        isDefault: true,
        isCurrent: true,
      },
      { organizationId: orgId, siteId: site.id, label: "Next", slug: "next" },
    ])
    .returning();
  if (!current || !next) throw new Error("no versions");
  nextVersionId = next.id;

  await db.insert(docPages).values(
    (
      [
        ["Install", "install", 0, current.id],
        ["Configure", "configure", 1, current.id],
        ["Zebra hunting", "guides/zebra", 2, current.id],
        ["Install", "install", 0, next.id],
      ] as const
    ).map(([title, slug, position, versionId]) => ({
      organizationId: orgId,
      siteId: site.id,
      versionId,
      title,
      slug,
      position,
    })),
  );
});

afterAll(async () => {
  for (const t of [docPages, docVersions, docSites]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

interface Answer {
  pages: { title: string; slug: string }[];
  total: number;
}

test("pages answer rows and a total, in the sidebar's own order", async () => {
  const page = (await (await req("/api/docs/pages")).json()) as Answer;
  expect(page.total).toBe(4);
  expect(page.pages.map((p) => p.title)).toEqual([
    "Install",
    "Install",
    "Configure",
    "Zebra hunting",
  ]);
});

test("the version filter narrows rows and total together", async () => {
  const next = (await (
    await req(`/api/docs/pages?versionId=${nextVersionId}`)
  ).json()) as Answer;
  expect(next.total).toBe(1);
  expect(next.pages[0]?.title).toBe("Install");
});

test("search matches the title and the address alike", async () => {
  const byTitle = (await (
    await req("/api/docs/pages?q=config")
  ).json()) as Answer;
  expect(byTitle.total).toBe(1);
  expect(byTitle.pages[0]?.slug).toBe("configure");

  // "guides" appears only in the slug — a writer hunts by address too.
  const bySlug = (await (
    await req("/api/docs/pages?q=guides")
  ).json()) as Answer;
  expect(bySlug.total).toBe(1);
  expect(bySlug.pages[0]?.title).toBe("Zebra hunting");
});

test("sorting comes from the allow-list, and an unknown field is the default", async () => {
  const byTitle = (await (
    await req("/api/docs/pages?sort=title&order=asc")
  ).json()) as Answer;
  expect(byTitle.pages.map((p) => p.title)).toEqual([
    "Configure",
    "Install",
    "Install",
    "Zebra hunting",
  ]);

  const unknown = (await (
    await req("/api/docs/pages?sort=body")
  ).json()) as Answer;
  expect(unknown.pages.map((p) => p.title)).toEqual([
    "Install",
    "Install",
    "Configure",
    "Zebra hunting",
  ]);
});

test("a page carries the total for rows it cannot show, and no page means every row", async () => {
  const paged = (await (
    await req("/api/docs/pages?page=2&perPage=3")
  ).json()) as Answer;
  expect(paged.pages).toHaveLength(1);
  expect(paged.total).toBe(4);

  const whole = (await (await req("/api/docs/pages")).json()) as Answer;
  expect(whole.pages).toHaveLength(4);
});
