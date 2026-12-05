import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import {
  campaignLists,
  campaigns,
  lists,
  segments,
  subscribers,
  subscriptions,
} from "./schema";
import { recipientsFor } from "./sending";

/**
 * The segment builder, proven where it matters.
 *
 * A segment is the structured replacement for the reference's SQL box, so the
 * things these tests hold are the reasons the SQL box was refused: whatever
 * somebody types is data, never query; the count shown is the count a send
 * produces; and no rule tree reaches anybody consent has excluded — the
 * unsubscribed, the blocklisted, the unconfirmed on a double opt-in list.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `segments-${suffix}@example.test`;
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;
const OTHER_ORG = `segments-other-${suffix}`;

let singleListId: string;
let doubleListId: string;
const people: Record<string, string> = {};

const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

const preview = async (definition: unknown, listIds?: string[]) => {
  const res = await post("/api/newsletter/segments/preview", {
    definition,
    ...(listIds ? { listIds } : {}),
  });
  return { status: res.status, body: (await res.json()) as { total?: number } };
};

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
    body: { name: `Segments ${suffix}`, slug: `segments-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [single] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Single ${suffix}`,
      optin: "single",
      publicKey: `seg-single-${suffix}`,
    })
    .returning();
  const [double] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: `Double ${suffix}`,
      optin: "double",
      publicKey: `seg-double-${suffix}`,
    })
    .returning();
  if (!single || !double) throw new Error("lists were not written");
  singleListId = single.id;
  doubleListId = double.id;

  /**
   * The cast. Sheffield is the city the segments hunt for, and each of the
   * last three Sheffield rows is somebody a segment must NOT reach: dave
   * unsubscribed, erin is blocklisted, fred never confirmed a double opt-in.
   */
  const cast: {
    key: string;
    attribs: Record<string, unknown>;
    status?: string;
    listId?: string;
    subscription?: string;
  }[] = [
    { key: "alice", attribs: { city: "Sheffield", spend: 200, plan: "pro" } },
    { key: "bob", attribs: { city: "Leeds", spend: 50, note: "50% off" } },
    {
      key: "cara",
      attribs: { city: "Sheffield", spend: 20, note: "half off" },
    },
    {
      key: "dave",
      attribs: { city: "Sheffield" },
      subscription: "unsubscribed",
    },
    { key: "erin", attribs: { city: "Sheffield" }, status: "blocklisted" },
    {
      key: "fred",
      attribs: { city: "Sheffield" },
      listId: undefined, // set below: the double opt-in list
      subscription: "unconfirmed",
    },
  ];
  for (const person of cast) {
    const [made] = await db
      .insert(subscribers)
      .values({
        organizationId: orgId,
        email: `${person.key}-${suffix}@example.test`,
        name: person.key,
        status: person.status ?? "enabled",
        attribs: person.attribs,
        token: crypto.randomUUID(),
      })
      .returning();
    if (!made) throw new Error("subscriber was not written");
    people[person.key] = made.id;
    await db.insert(subscriptions).values({
      organizationId: orgId,
      subscriberId: made.id,
      listId: person.key === "fred" ? doubleListId : singleListId,
      status: person.subscription ?? "confirmed",
    });
  }

  // Another business's Sheffield resident: the row that shows up the moment
  // any of this widens past its organization.
  const [gus] = await db
    .insert(subscribers)
    .values({
      organizationId: OTHER_ORG,
      email: `gus-${suffix}@example.test`,
      name: "gus",
      attribs: { city: "Sheffield" },
      token: crypto.randomUUID(),
    })
    .returning();
  const [otherList] = await db
    .insert(lists)
    .values({
      organizationId: OTHER_ORG,
      name: `Other ${suffix}`,
      publicKey: `seg-other-${suffix}`,
    })
    .returning();
  if (!gus || !otherList) throw new Error("other org rows were not written");
  await db.insert(subscriptions).values({
    organizationId: OTHER_ORG,
    subscriberId: gus.id,
    listId: otherList.id,
    status: "confirmed",
  });
  await db.insert(segments).values({
    organizationId: OTHER_ORG,
    name: `Not yours ${suffix}`,
    definition: {
      match: "all",
      rules: [{ field: "name", op: "is", value: "gus" }],
    },
  });
});

afterAll(async () => {
  await dropOrganization(OTHER_ORG);
  for (const owner of [orgId, OTHER_ORG]) {
    await db.delete(campaigns).where(eq(campaigns.organizationId, owner));
    await db.delete(segments).where(eq(segments.organizationId, owner));
    await db
      .delete(subscriptions)
      .where(eq(subscriptions.organizationId, owner));
    await db.delete(subscribers).where(eq(subscribers.organizationId, owner));
    await db.delete(lists).where(eq(lists.organizationId, owner));
  }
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

// ------------------------------------------------------------- the builder

test("a segment built from attributes selects exactly the right people", async () => {
  const { status, body } = await preview({
    match: "all",
    rules: [{ field: "attribs.city", op: "is", value: "sheffield" }],
  });
  expect(status).toBe(200);
  // Alice and Cara: of the five Sheffield rows in this org, dave unsubscribed,
  // erin is blocklisted and fred never confirmed — and gus is another
  // business's subscriber altogether.
  expect(body.total).toBe(2);
});

test("all-of and any-of group, and groups nest", async () => {
  // Sheffield AND spent over 100: alice only.
  const both = await preview({
    match: "all",
    rules: [
      { field: "attribs.city", op: "is", value: "Sheffield" },
      { field: "attribs.spend", op: "gt", value: "100" },
    ],
  });
  expect(both.body.total).toBe(1);

  // (Sheffield AND spent over 100) OR from Leeds: alice and bob.
  const either = await preview({
    match: "any",
    rules: [
      {
        match: "all",
        rules: [
          { field: "attribs.city", op: "is", value: "Sheffield" },
          { field: "attribs.spend", op: "gt", value: "100" },
        ],
      },
      { field: "attribs.city", op: "is", value: "Leeds" },
    ],
  });
  expect(either.body.total).toBe(2);

  // An attribute someone simply has, or has not.
  const has = await preview({
    match: "all",
    rules: [{ field: "attribs.plan", op: "exists" }],
  });
  expect(has.body.total).toBe(1);
  const lacks = await preview({
    match: "all",
    rules: [{ field: "attribs.plan", op: "missing" }],
  });
  expect(lacks.body.total).toBe(2); // of reachable alice, bob and cara: bob and cara
});

test("a value full of SQL is data, and a % is a percent sign", async () => {
  const injected = await preview({
    match: "all",
    rules: [
      {
        field: "attribs.city",
        op: "contains",
        value: "'; drop table newsletter.subscribers; --",
      },
    ],
  });
  expect(injected.status).toBe(200);
  expect(injected.body.total).toBe(0);
  // The table is still there, with everybody in it.
  const [counted] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(subscribers)
    .where(eq(subscribers.organizationId, orgId));
  expect(counted?.total).toBe(6);

  // "%" as a value matches the note that contains one, not every row.
  const percent = await preview({
    match: "all",
    rules: [{ field: "attribs.note", op: "contains", value: "%" }],
  });
  expect(percent.body.total).toBe(1); // bob's "50% off"; cara's "half off" is not matched

  // A number-shaped comparison against a word does not blow up, it just
  // matches nothing — dave's city is a word, not a number.
  const word = await preview({
    match: "all",
    rules: [{ field: "attribs.city", op: "gt", value: "10" }],
  });
  expect(word.body.total).toBe(0);
});

test("what the builder will not accept", async () => {
  const cases: unknown[] = [
    { match: "some", rules: [] },
    { match: "all", rules: [] },
    { match: "all", rules: [{ field: "status", op: "is", value: "enabled" }] },
    { match: "all", rules: [{ field: "email", op: "regex", value: ".*" }] },
    { match: "all", rules: [{ field: "email", op: "gt", value: "5" }] },
    {
      match: "all",
      rules: [{ field: "attribs.spend", op: "gt", value: "ten" }],
    },
    { match: "all", rules: [{ field: "attribs.city", op: "is" }] },
    // Names every object inherits are not operators or fields either; these
    // reached the query until 4 December 2026 and came back as a 500.
    {
      match: "all",
      rules: [{ field: "attribs.spend", op: "constructor", value: "5" }],
    },
    {
      match: "all",
      rules: [{ field: "attribs.spend", op: "toString", value: "5" }],
    },
    { match: "all", rules: [{ field: "constructor", op: "is", value: "x" }] },
  ];
  for (const definition of cases) {
    const { status } = await preview(definition);
    expect(status, JSON.stringify(definition)).toBe(400);
  }
});

// ------------------------------------------------- consent governs, always

test("no segment reaches the unsubscribed, the blocklisted, or the unconfirmed", async () => {
  // A rule that matches every human in the table — including dave, erin,
  // fred and gus. The segment says who; consent still says whether.
  const everyone = await preview({
    match: "all",
    rules: [{ field: "email", op: "contains", value: "@example.test" }],
  });
  expect(everyone.body.total).toBe(3);

  // And by name, to leave no doubt: alice, bob and cara can be written to;
  // dave, erin, fred and gus cannot, whatever a segment says.
  for (const [key, expected] of [
    ["alice", 1],
    ["bob", 1],
    ["cara", 1],
    ["dave", 0],
    ["erin", 0],
    ["fred", 0],
    ["gus", 0],
  ] as const) {
    const one = await preview({
      match: "all",
      rules: [{ field: "name", op: "is", value: key }],
    });
    expect(one.body.total, key).toBe(expected);
  }
});

// ------------------------------------------- the count is the send's count

test("the number shown is the number a send would write down", async () => {
  const madeSegment = await post("/api/newsletter/segments", {
    name: `Sheffield ${suffix}`,
    definition: {
      match: "all",
      rules: [{ field: "attribs.city", op: "is", value: "Sheffield" }],
    },
  });
  expect(madeSegment.status).toBe(201);
  const { segment } = (await madeSegment.json()) as { segment: { id: string } };

  const madeCampaign = await post("/api/newsletter/campaigns", {
    name: `To Sheffield ${suffix}`,
    subject: "Hello Sheffield",
    listIds: [singleListId, doubleListId],
    segmentId: segment.id,
  });
  expect(madeCampaign.status).toBe(201);
  const { campaign } = (await madeCampaign.json()) as {
    campaign: { id: string; segmentId: string | null };
  };
  expect(campaign.segmentId).toBe(segment.id);

  // recipientsFor is what startCampaign writes into campaign_messages —
  // the rows that ARE the send. Alice and cara, nobody else.
  const recipients = await recipientsFor(orgId, campaign.id);
  expect(recipients.sort()).toEqual(
    [people.alice as string, people.cara as string].sort(),
  );

  const audience = await app.request(
    `http://localhost/api/newsletter/campaigns/${campaign.id}/audience`,
    { headers },
  );
  expect(((await audience.json()) as { total: number }).total).toBe(
    recipients.length,
  );

  const shown = await preview(
    {
      match: "all",
      rules: [{ field: "attribs.city", op: "is", value: "Sheffield" }],
    },
    [singleListId, doubleListId],
  );
  expect(shown.body.total).toBe(recipients.length);

  // While a campaign that could still send names it, the segment stays.
  const refused = await app.request(
    `http://localhost/api/newsletter/segments/${segment.id}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);

  // A campaign whose segment row is somehow gone reaches nobody, not everybody.
  await db
    .delete(campaigns)
    .where(
      and(eq(campaigns.id, campaign.id), eq(campaigns.organizationId, orgId)),
    );
  await db
    .delete(campaignLists)
    .where(eq(campaignLists.campaignId, campaign.id));
  const orphaned = await post("/api/newsletter/campaigns", {
    name: `Orphaned ${suffix}`,
    subject: "x",
    listIds: [singleListId],
    segmentId: segment.id,
  });
  const orphan = ((await orphaned.json()) as { campaign: { id: string } })
    .campaign;
  await db
    .update(campaigns)
    .set({ segmentId: sql`${crypto.randomUUID()}::uuid` })
    .where(eq(campaigns.id, orphan.id));
  expect(await recipientsFor(orgId, orphan.id)).toEqual([]);
});

// ----------------------------------------------------------- the housekeeping

test("the builder offers what the data actually holds", async () => {
  const res = await app.request(
    "http://localhost/api/newsletter/segments/fields",
    {
      headers,
    },
  );
  expect(res.status).toBe(200);
  const { fields } = (await res.json()) as {
    fields: { field: string; kind: string }[];
  };
  const names = fields.map((f) => f.field);
  expect(names).toContain("email");
  expect(names).toContain("name");
  expect(names).toContain("attribs.city");
  expect(names).toContain("attribs.spend");
  expect(fields.find((f) => f.field === "attribs.spend")?.kind).toBe("number");
  expect(fields.find((f) => f.field === "attribs.city")?.kind).toBe("string");
  // Another business's attribute keys are not on the menu.
  expect(names.every((n) => !n.includes("not-yours"))).toBe(true);
});

test("segments are the business's own", async () => {
  const listed = await app.request("http://localhost/api/newsletter/segments", {
    headers,
  });
  const { segments: mine } = (await listed.json()) as {
    segments: { name: string }[];
  };
  expect(mine.some((s) => s.name.startsWith("Not yours"))).toBe(false);

  // Another organization's segment id answers 404, edited or deleted.
  const [theirs] = await db
    .select({ id: segments.id })
    .from(segments)
    .where(eq(segments.organizationId, OTHER_ORG));
  if (!theirs) throw new Error("the other org's segment is missing");
  const patched = await app.request(
    `http://localhost/api/newsletter/segments/${theirs.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ name: "stolen" }) },
  );
  expect(patched.status).toBe(404);
  const removed = await app.request(
    `http://localhost/api/newsletter/segments/${theirs.id}`,
    { method: "DELETE", headers },
  );
  expect(removed.status).toBe(404);
});
