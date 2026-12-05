import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, dropUsers } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { domains, link as linkTable, linkTags, tags } from "./schema";

/**
 * Putting a tag on a link, finding the links with it, and changing where a
 * domain sends a stray visitor.
 *
 * The tag half was the module's worst reachability hole: `setTags`, the
 * ownership check behind it and the `link_tags` table were all finished, and
 * the only screen that mentioned a tag made one, coloured it and deleted it.
 * Narrowing the list by one is the part that had no server behind it at all,
 * and it is done in SQL rather than over the fetched rows because a filter
 * applied after paging pages the wrong set.
 *
 * The domain half is the same shape one step smaller: both addresses could
 * only be typed while claiming the host, which is before anybody knows them.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `linktags-${suffix}@x.test`;
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const app = registerForTest(links);

let headers: Headers;
let orgId: string;
let spring: string;
let paper: string;
let domainId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

const makeLink = async (body: Record<string, unknown>) => {
  const res = await req("/api/links", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const made = (await res.json()) as { link?: { id: string } };
  if (!made.link) throw new Error(`link not made: ${JSON.stringify(made)}`);
  return made.link.id;
};

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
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
    body: { name: `Links ${suffix}`, slug: `linktags-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const made = await db
    .insert(tags)
    .values([
      { organizationId: orgId, name: `spring-${suffix}`, color: "#16a34a" },
      { organizationId: orgId, name: `paper-${suffix}`, color: "#f59e0b" },
    ])
    .returning();
  spring = made[0]?.id ?? "";
  paper = made[1]?.id ?? "";

  const [domain] = await db
    .insert(domains)
    .values({
      organizationId: orgId,
      host: `tagdomain-${suffix}.test`,
      verifyToken: "sentrello-verify=q",
      verifiedAt: new Date(),
    })
    .returning();
  domainId = domain?.id ?? "";
});

afterAll(async () => {
  await dropOrganization(orgId);
  await dropUsers(email);
});

test("a link is made with tags on it, and the list says so", async () => {
  const id = await makeLink({
    url: "https://acme.test/flyer",
    key: `flyer-${suffix}`,
    tagIds: [spring, paper],
  });

  const listed = (await (await req("/api/links")).json()) as {
    links: { id: string; tagIds: string[] }[];
  };
  const row = listed.links.find((link) => link.id === id);
  expect(row?.tagIds?.slice().sort()).toEqual([spring, paper].sort());
});

test("saving a link with one tag takes the other one off", async () => {
  const id = await makeLink({
    url: "https://acme.test/poster",
    key: `poster-${suffix}`,
    tagIds: [spring, paper],
  });

  const saved = await req(`/api/links/${id}`, {
    method: "PUT",
    body: JSON.stringify({ tagIds: [paper] }),
  });
  expect(saved.status).toBe(200);

  const listed = (await (await req("/api/links")).json()) as {
    links: { id: string; tagIds: string[] }[];
  };
  expect(listed.links.find((link) => link.id === id)?.tagIds).toEqual([paper]);
});

test("the list narrows to one tag, and the total agrees with the rows", async () => {
  /*
   * The total is the assertion that matters. A screen filtering the page it
   * was handed would show two links under a count of five, and the count is
   * what somebody reads to know whether the campaign is all there.
   */
  await makeLink({
    url: "https://acme.test/email",
    key: `email-${suffix}`,
    tagIds: [spring],
  });
  await makeLink({
    url: "https://acme.test/plain",
    key: `plain-${suffix}`,
  });

  const only = (await (
    await req(`/api/links?tagId=${spring}&page=1&perPage=50`)
  ).json()) as { links: { key: string }[]; total: number };

  expect(only.links.map((link) => link.key).sort()).toEqual([
    `email-${suffix}`,
    `flyer-${suffix}`,
  ]);
  expect(only.total).toBe(2);
});

test("a tag belonging to nobody here does not stick to a link", async () => {
  // The ownership check has always been there; this is the first thing that
  // could reach it, and an id from another business must not become a tag
  // that reads back as one of ours.
  const id = await makeLink({
    url: "https://acme.test/other",
    key: `other-${suffix}`,
    tagIds: [crypto.randomUUID()],
  });
  const listed = (await (await req("/api/links")).json()) as {
    links: { id: string; tagIds: string[] }[];
  };
  expect(listed.links.find((link) => link.id === id)?.tagIds).toEqual([]);
});

test("where a domain sends a bare visit can be changed afterwards", async () => {
  const saved = await req(`/api/links/domains/${domainId}`, {
    method: "PUT",
    body: JSON.stringify({
      rootUrl: "https://acme.test/home",
      notFoundUrl: "https://acme.test/lost",
    }),
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()) as { domain: { rootUrl: string } }).toMatchObject(
    { domain: { rootUrl: "https://acme.test/home" } },
  );

  // Emptying the box clears it rather than being ignored, or a business
  // could set an address and never take it back off.
  const cleared = await req(`/api/links/domains/${domainId}`, {
    method: "PUT",
    body: JSON.stringify({ rootUrl: "", notFoundUrl: "" }),
  });
  expect((await cleared.json()) as { domain: { rootUrl: null } }).toMatchObject(
    { domain: { rootUrl: null } },
  );
});

test("a domain will not be pointed at anything but http or https", async () => {
  const refused = await req(`/api/links/domains/${domainId}`, {
    method: "PUT",
    body: JSON.stringify({ rootUrl: "javascript:alert(1)" }),
  });
  expect(refused.status).toBe(400);
});

/**
 * The host is not this edit's to change.
 *
 * Changing it would move every link printed on the domain, so it is fixed by
 * design — and sent here it was answered 200 and kept as it was, which told
 * the caller it had moved.
 */
test("a domain's host sent to its edit is refused by name", async () => {
  const res = await req(`/api/links/domains/${domainId}`, {
    method: "PUT",
    body: JSON.stringify({
      rootUrl: "https://acme.test/half-saved",
      host: "go.elsewhere.test",
    }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("host");
});

test("a tag on a deleted link goes with it, without anybody sweeping", async () => {
  /*
   * `link_tags` is the one table here with no `organizationId`, so the sweep
   * that keyed every business table to `organizations` passed over it — and
   * it became the only table a deleted business left behind. The routes
   * cleaned up by hand, which covers a link deleted through the screen and
   * nothing else; a cascade from above them, which is what deleting an
   * organization is, left the pairs pointing at nothing.
   *
   * Deliberately deleted straight from the table rather than through the
   * route, because the route's own tidying is what hid this for a month.
   */
  const id = await makeLink({
    url: "https://acme.test/cascade",
    key: `cascade-${suffix}`,
    tagIds: [spring],
  });
  expect(
    await db.select().from(linkTags).where(eq(linkTags.linkId, id)),
  ).toHaveLength(1);

  await db
    .delete(linkTable)
    .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)));

  expect(
    await db.select().from(linkTags).where(eq(linkTags.linkId, id)),
  ).toHaveLength(0);
});

test("a link edit of the wrong shape is refused, not quietly cleared", async () => {
  const id = await makeLink({ url: "https://example.test/shape" });
  for (const wrong of [
    { geo: "US" },
    { testVariants: "half" },
    // A list whose entries aren't objects: `null.url` used to answer 500.
    { testVariants: [null, null] },
    { testVariants: ["https://a.test", "https://b.test"] },
    { testVariants: [[], []] },
    { previewImageUrl: "not a picture" },
    { cloak: "yes" },
  ]) {
    const res = await req(`/api/links/${id}`, {
      method: "PUT",
      body: JSON.stringify({ url: "https://example.test/shape", ...wrong }),
    });
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
});
