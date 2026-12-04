import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import { campaignLists, campaigns, lists, newsletterSettings } from "./schema";

/**
 * The campaigns list: paged, searched, sorted — the same shape the
 * subscribers list already has, plus the `status` filter it always had.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `campaigns-api-${suffix}@example.test`;

const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

const OTHER_ORG = `other-org-${suffix}`;

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Campaigns API ${suffix}`, slug: `campaigns-api-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Three campaigns, deliberately out of every ordering this could produce,
  // so a test reading them back sorted cannot pass by accident of insertion
  // order. One is a draft, one is running, one has finished, so the existing
  // `status` filter has something to hold onto.
  await db.insert(campaigns).values([
    {
      organizationId: orgId,
      name: `Bea's letter ${suffix}`,
      subject: "Bea",
      status: "draft",
      archiveSlug: `bea-${suffix}`,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      organizationId: orgId,
      name: `Amy's letter ${suffix}`,
      subject: "Amy",
      status: "running",
      archiveSlug: `amy-${suffix}`,
      createdAt: new Date("2026-01-03T00:00:00Z"),
    },
    {
      organizationId: orgId,
      name: `Cid's letter ${suffix}`,
      subject: "Cid",
      status: "finished",
      archiveSlug: `cid-${suffix}`,
      createdAt: new Date("2026-01-02T00:00:00Z"),
    },
  ]);

  // Another business's campaign, worth sorting to the very top by every
  // field this endpoint offers — if sorting or search ever widened the query
  // past its organization filter, this is the row that would show up first.
  await db.insert(campaigns).values({
    organizationId: OTHER_ORG,
    name: `AAA not yours ${suffix}`,
    subject: "not yours",
    status: "draft",
    archiveSlug: `aaa-${suffix}`,
    createdAt: new Date("2026-01-04T00:00:00Z"),
  });
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  await db.delete(campaigns).where(eq(campaigns.organizationId, orgId));
  await db.delete(campaigns).where(eq(campaigns.organizationId, OTHER_ORG));

  const { schema } = await import("@sentrello/db");
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

test("the response is paged: campaigns and a total", async () => {
  const res = await app.request("http://localhost/api/newsletter/campaigns", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: unknown[]; total: number };
  expect(Array.isArray(body.campaigns)).toBe(true);
  expect(body.total).toBe(3);
});

test("with no parameters, campaigns come back newest first — the endpoint's old default", async () => {
  const res = await app.request("http://localhost/api/newsletter/campaigns", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  expect(body.campaigns.map((c) => c.name)).toEqual([
    `Amy's letter ${suffix}`,
    `Cid's letter ${suffix}`,
    `Bea's letter ${suffix}`,
  ]);
});

test("campaigns can be sorted by name", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/campaigns?sort=name&order=asc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  const names = body.campaigns.map((c) => c.name);
  expect(names).toEqual([...names].sort());
});

test("campaigns can be searched by name or subject", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/campaigns?q=Amy",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  expect(body.campaigns.map((c) => c.name)).toEqual([`Amy's letter ${suffix}`]);
});

test("the status filter still works exactly as it did", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/campaigns?status=running",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  expect(body.campaigns.map((c) => c.name)).toEqual([`Amy's letter ${suffix}`]);
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering (newest first)
  // exactly like an unknown field does, not hand a function to the query
  // builder.
  const res = await app.request(
    "http://localhost/api/newsletter/campaigns?sort=constructor",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  expect(body.campaigns.map((c) => c.name)).toEqual([
    `Amy's letter ${suffix}`,
    `Cid's letter ${suffix}`,
    `Bea's letter ${suffix}`,
  ]);
});

test("a prototype property still honours the order it was asked for", async () => {
  // The fallback goes through the map (`sortFields.createdAt`, built with
  // `direction` already applied) rather than a hard-coded default — so an
  // unknown sort key paired with order=asc still reverses, instead of the
  // order silently reverting to the default direction along with the field.
  const res = await app.request(
    "http://localhost/api/newsletter/campaigns?sort=constructor&order=asc",
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { campaigns: { name: string }[] };
  expect(body.campaigns.map((c) => c.name)).toEqual([
    `Bea's letter ${suffix}`,
    `Cid's letter ${suffix}`,
    `Amy's letter ${suffix}`,
  ]);
});

test("sorting and searching hold the organization filter", async () => {
  const res = await app.request(
    `http://localhost/api/newsletter/campaigns?sort=name&order=asc&q=${suffix}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    campaigns: { name: string; organizationId: string }[];
  };
  expect(body.campaigns.length).toBe(3);
  for (const campaign of body.campaigns) {
    expect(campaign.organizationId).toBe(orgId);
  }
  // Every one of ours matches the search; the other business's campaign —
  // which would sort first alphabetically — must never appear.
  expect(body.campaigns.some((c) => c.name.startsWith("AAA not yours"))).toBe(
    false,
  );
});

test("a campaign can never use another organization's template", async () => {
  // The template is the whole rendered document around the body; an
  // unverified id here sent a campaign under another business's design.
  const { templates } = await import("./schema");
  const [theirs] = await db
    .insert(templates)
    .values({
      organizationId: OTHER_ORG,
      name: "Their Design",
    })
    .returning();
  if (!theirs) throw new Error("could not create the foreign template");

  const made = await app.request("http://localhost/api/newsletter/campaigns", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Poisoned ${suffix}`, templateId: theirs.id }),
  });
  expect(made.status).toBe(404);

  // And the same door on edit.
  const [mine] = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(eq(campaigns.organizationId, orgId))
    .limit(1);
  if (!mine) throw new Error("no campaign to edit");
  const patched = await app.request(
    `http://localhost/api/newsletter/campaigns/${mine.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ templateId: theirs.id }),
    },
  );
  expect(patched.status).toBe(404);

  await db.delete(templates).where(eq(templates.id, theirs.id));
});

/**
 * The archive is the one page here that renders HTML somebody typed.
 *
 * A campaign body is written by the business and rendering it is the whole point of
 * an archive — but "the business" is one staff member holding `newsletter:update`
 * and nothing else, and the page is served from the application's own origin to
 * whoever opens it, including an admin with a session. A `<script>` in a body ran
 * there with nothing to stop it, which is one role reaching another's.
 *
 * The body still renders. What is asserted is the policy that makes rendering it
 * safe: no script, nothing fetched from elsewhere, and no framing.
 */
test("the archive renders a campaign body under a policy that cannot run it", async () => {
  await db
    .insert(newsletterSettings)
    .values({ organizationId: orgId, archiveEnabled: true })
    .onConflictDoUpdate({
      target: newsletterSettings.organizationId,
      set: { archiveEnabled: true },
    });

  const slug = `csp-${suffix}`;
  await db.insert(campaigns).values({
    organizationId: orgId,
    name: `Policy ${suffix}`,
    subject: `Policy ${suffix}`,
    bodyHtml: "<p>Hello</p><script>window.__ran = true</script>",
    status: "finished",
    finishedAt: new Date(),
    archive: true,
    archiveSlug: slug,
  });

  const page = await app.request(`http://localhost/newsletter/archive/${slug}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  // The body is rendered — that is the feature.
  expect(html).toContain("Hello");

  const policy = page.headers.get("content-security-policy") ?? "";
  expect(
    policy,
    "the archive renders typed HTML with no policy on it",
  ).toContain("default-src 'none'");
  expect(policy).not.toContain("script-src");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
});

/**
 * An edit that could not be read is refused. Five fields were stored as the
 * words "[object Object]", and a template sent as a list took the campaign's
 * design away and left it a bare page.
 */
test("a campaign edit refuses an object for text and a list for a template", async () => {
  const made = await app.request("http://localhost/api/newsletter/campaigns", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Shape check ${suffix}` }),
  });
  expect(made.status).toBe(201);
  const { campaign } = (await made.json()) as { campaign: { id: string } };
  for (const body of [
    { subject: {} },
    { fromName: ["500"] },
    { bodyHtml: {} },
    { templateId: [] },
    { segmentId: {} },
  ]) {
    const res = await app.request(
      `http://localhost/api/newsletter/campaigns/${campaign.id}`,
      { method: "PATCH", headers, body: JSON.stringify(body) },
    );
    expect([Object.keys(body)[0], res.status]).toEqual([
      Object.keys(body)[0],
      400,
    ]);
  }
  const created = await app.request(
    "http://localhost/api/newsletter/campaigns",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: `Shape check two ${suffix}`,
        templateId: {},
      }),
    },
  );
  expect(created.status).toBe(400);
});

test("an archived list cannot be put on a campaign, and one archived since stays", async () => {
  const [kept, shelved] = await db
    .insert(lists)
    .values([
      {
        organizationId: orgId,
        name: `Kept ${suffix}`,
        publicKey: crypto.randomUUID(),
      },
      {
        organizationId: orgId,
        name: `Shelved ${suffix}`,
        publicKey: crypto.randomUUID(),
      },
    ])
    .returning();
  if (!kept || !shelved) throw new Error("no lists");
  await db
    .update(lists)
    .set({ archived: true })
    .where(eq(lists.id, shelved.id));

  const post = (body: unknown) =>
    app.request("http://localhost/api/newsletter/campaigns", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const patch = (id: string, body: unknown) =>
    app.request(`http://localhost/api/newsletter/campaigns/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });

  const refused = await post({
    name: `Onto shelved ${suffix}`,
    listIds: [shelved.id],
  });
  expect(refused.status).toBe(400);

  const made = await post({ name: `Onto kept ${suffix}`, listIds: [kept.id] });
  expect(made.status).toBe(201);
  const { campaign } = (await made.json()) as { campaign: { id: string } };
  expect(
    (await patch(campaign.id, { listIds: [kept.id, shelved.id] })).status,
  ).toBe(400);
  const on = await db
    .select({ listId: campaignLists.listId })
    .from(campaignLists)
    .where(eq(campaignLists.campaignId, campaign.id));
  expect(on.map((l) => l.listId)).toEqual([kept.id]);

  // Archived after the campaign was set up to it: the editor sends it back
  // with every tick, and the campaign can still be changed.
  await db.update(lists).set({ archived: true }).where(eq(lists.id, kept.id));
  expect(
    (await patch(campaign.id, { listIds: [kept.id], name: "Renamed" })).status,
  ).toBe(200);
});
