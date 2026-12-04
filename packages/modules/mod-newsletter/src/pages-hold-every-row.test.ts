import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";
import {
  bounces,
  campaignMessages,
  campaigns,
  lists,
  segments,
  subscribers,
} from "./schema";

/**
 * A page that repeats or skips a row.
 *
 * Campaigns, lists, segments, subscribers and bounces were each ordered by one
 * column that rows share and paged by offset. Postgres hands back rows that
 * tie in whichever order its sort reaches them, and that order is not the same
 * from one page to the next — so reading every page showed some rows twice and
 * others never. A campaign's messages had no order at all, and a send moves
 * them while somebody pages through.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `nlpages-${suffix}@example.test`;
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

const ROWS = 60;
/** Three values for sixty rows, so every page boundary falls inside a tie. */
const stamp = (n: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, n % 3));

async function readAll(
  pathFor: (page: number) => string,
  key: string,
  pages: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= pages; page += 1) {
    const res = await app.request(`http://localhost${pathFor(page)}`, {
      headers,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, { id: string }[]>;
    ids.push(...(body[key] ?? []).map((row) => row.id));
  }
  return ids;
}

function onceEach(read: string[], made: { id: string }[]) {
  expect(new Set(read).size).toBe(read.length);
  expect([...read].sort()).toEqual(made.map((row) => row.id).sort());
}

let people: { id: string }[] = [];

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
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
    body: { name: `News pages ${suffix}`, slug: `nlpages-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  // Sixty people on three statuses: the subscribers list sorted by status.
  people = await db
    .insert(subscribers)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        email: `p${n}-${suffix}@example.test`,
        token: `t-${n}-${suffix}`,
        createdAt: stamp(n),
      })),
    )
    .returning({ id: subscribers.id });
});

afterAll(async () => {
  // Everything here cascades from the organization.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

test("campaigns made in the same second are each on one page", async () => {
  const made = await db
    .insert(campaigns)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        name: `Issue ${n}`,
        subject: "News",
        createdAt: stamp(n),
      })),
    )
    .returning({ id: campaigns.id });
  onceEach(
    await readAll(
      (page) => `/api/newsletter/campaigns?perPage=10&page=${page}`,
      "campaigns",
      6,
    ),
    made,
  );
});

test("lists and segments made in the same second are each on one page", async () => {
  const madeLists = await db
    .insert(lists)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        name: `Customers ${n}`,
        publicKey: `k-${n}-${suffix}`,
        createdAt: stamp(n),
      })),
    )
    .returning({ id: lists.id });
  onceEach(
    await readAll(
      (page) => `/api/newsletter/lists?sort=createdAt&perPage=10&page=${page}`,
      "lists",
      6,
    ),
    madeLists,
  );

  const madeSegments = await db
    .insert(segments)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        name: `Regulars ${n}`,
        createdAt: stamp(n),
      })),
    )
    .returning({ id: segments.id });
  onceEach(
    await readAll(
      (page) =>
        `/api/newsletter/segments?sort=createdAt&perPage=10&page=${page}`,
      "segments",
      6,
    ),
    madeSegments,
  );
});

test("subscribers sorted by when they joined are each on one page", async () => {
  onceEach(
    await readAll(
      (page) =>
        `/api/newsletter/subscribers?sort=createdAt&perPage=10&page=${page}`,
      "subscribers",
      6,
    ),
    people,
  );
});

test("bounces recorded in the same second are each on one page", async () => {
  const made = await db
    .insert(bounces)
    .values(
      people.map((person, n) => ({
        organizationId: orgId,
        subscriberId: person.id,
        at: stamp(n),
      })),
    )
    .returning({ id: bounces.id });
  onceEach(
    await readAll(
      (page) => `/api/newsletter/bounces?perPage=10&page=${page}`,
      "bounces",
      6,
    ),
    made,
  );
});

test("a campaign's messages are each on one page while it sends", async () => {
  const [issue] = await db
    .insert(campaigns)
    .values({ organizationId: orgId, name: "Big send", subject: "News" })
    .returning();
  if (!issue) throw new Error("no campaign");
  // One message a person, past two pages of a hundred.
  const audience = await db
    .insert(subscribers)
    .values(
      Array.from({ length: 4 * ROWS }, (_, n) => ({
        organizationId: orgId,
        email: `send${n}-${suffix}@example.test`,
        token: `t-send-${n}-${suffix}`,
      })),
    )
    .returning({ id: subscribers.id });
  const made = await db
    .insert(campaignMessages)
    .values(
      audience.map((person) => ({
        organizationId: orgId,
        campaignId: issue.id,
        subscriberId: person.id,
      })),
    )
    .returning({ id: campaignMessages.id });

  const path = (page: number) =>
    `/api/newsletter/campaigns/${issue.id}/messages?page=${page}`;
  const read = await readAll(path, "messages", 1);
  // The sender marks a batch sent between one page and the next.
  await db
    .update(campaignMessages)
    .set({ status: "sent", sentAt: new Date() })
    .where(
      inArray(
        campaignMessages.id,
        made.slice(0, 120).map((row) => row.id),
      ),
    );
  for (const page of [2, 3]) {
    const res = await app.request(`http://localhost${path(page)}`, {
      headers,
    });
    const body = (await res.json()) as { messages: { id: string }[] };
    read.push(...body.messages.map((row) => row.id));
  }
  onceEach(read, made);
});
