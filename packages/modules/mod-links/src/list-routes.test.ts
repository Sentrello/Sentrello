import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import links from "./index";
import { link as linkTable, webhookDeliveries, webhooks } from "./schema";

/**
 * The two lists this module answers through the shared machinery, exercised
 * as routes: the links themselves (search, folder and archive filters it
 * always had, now with sort, pages and a total), and one endpoint's
 * delivery log (a status and a date range, because it is an audit trail).
 *
 * The links route keeps its unpaged answer for the caller that never asks
 * for a page — the analytics screen's link picker — which is part of the
 * contract, not a leftover.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const app = registerForTest(links);

let headers: Headers;
let orgId: string;
let hookId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );

  const signUp = await signUpAsOwner({
    email: `linklists-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Links ${suffix}`, slug: `linklists-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await db.insert(linkTable).values(
    (
      [
        ["spring", "https://acme.test/spring", null],
        ["summer", "https://acme.test/summer", null],
        ["attic", "https://acme.test/attic", new Date()],
      ] as const
    ).map(([key, url, archivedAt]) => ({
      organizationId: orgId,
      key,
      url,
      archivedAt,
    })),
  );

  const [hook] = await db
    .insert(webhooks)
    .values({
      organizationId: orgId,
      url: "https://1.1.1.1/hook",
      secret: secrets.seal("srws_test"),
      events: ["click"],
    })
    .returning();
  if (!hook) throw new Error("could not create the webhook");
  hookId = hook.id;

  const day = 86_400_000;
  await db.insert(webhookDeliveries).values(
    (
      [
        ["delivered", 1],
        ["delivered", 8],
        ["abandoned", 8],
      ] as const
    ).map(([status, daysAgo]) => ({
      organizationId: orgId,
      webhookId: hookId,
      event: "click",
      payload: { event: "click" },
      status,
      createdAt: new Date(Date.now() - daysAgo * day),
    })),
  );
});

afterAll(async () => {
  for (const t of [webhookDeliveries, webhooks, linkTable]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a paged ask answers rows, a total, and leaves the archive out", async () => {
  const page = (await (
    await req("/api/links?page=1&perPage=1&sort=key&order=asc")
  ).json()) as { links: { key: string }[]; total: number };
  expect(page.links.map((l) => l.key)).toEqual(["spring"]);
  expect(page.total).toBe(2);
});

test("the archive filter is the way back in", async () => {
  // "yes" widens the list to include the archive — it has always meant
  // "show me everything", not "only the attic" — and the total agrees.
  const page = (await (
    await req("/api/links?archived=yes&page=1&perPage=10&sort=key&order=asc")
  ).json()) as { links: { key: string }[]; total: number };
  expect(page.links.map((l) => l.key)).toEqual(["attic", "spring", "summer"]);
  expect(page.total).toBe(3);
});

test("a caller that never asks for a page still gets everything current", async () => {
  const all = (await (await req("/api/links")).json()) as {
    links: unknown[];
    total: number;
  };
  expect(all.links).toHaveLength(2);
  expect(all.total).toBe(2);
});

test("the delivery log filters by status and by a date range", async () => {
  const abandoned = (await (
    await req(`/api/links/webhooks/${hookId}/deliveries?status=abandoned`)
  ).json()) as {
    deliveries: unknown[];
    total: number;
    counts: { delivered: number; pending: number; abandoned: number };
  };
  expect(abandoned.total).toBe(1);
  // The counts describe the endpoint, not the slice being read.
  expect(abandoned.counts).toEqual({
    delivered: 2,
    pending: 0,
    abandoned: 1,
  });

  const day = 86_400_000;
  const iso = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * day).toISOString().slice(0, 10);
  // The last four days: only yesterday's delivery falls inside.
  const ranged = (await (
    await req(
      `/api/links/webhooks/${hookId}/deliveries?from=${iso(4)}&to=${iso(0)}`,
    )
  ).json()) as { deliveries: { status: string }[]; total: number };
  expect(ranged.total).toBe(1);
  expect(ranged.deliveries[0]?.status).toBe("delivered");
});

/**
 * Text or a refusal. Nine of a link's fields went through `String()`, so `{}`
 * was stored as the words "[object Object]" and a key of `["500"]` as "500".
 */
test("a link refuses an object or a list where text belongs", async () => {
  for (const body of [
    { url: "https://acme.test/a", key: `obj-${suffix}`, comment: {} },
    { url: "https://acme.test/b", key: `utm-${suffix}`, utmSource: ["500"] },
    { url: "https://acme.test/c", key: ["500"] },
  ]) {
    const res = await app.request("http://localhost/api/links", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect([JSON.stringify(body), res.status]).toEqual([
      JSON.stringify(body),
      400,
    ]);
  }
});

/**
 * An id or a refusal. The events list put `?linkId` straight into a filter on
 * a uuid column, so a mistyped id was Postgres's error to report.
 */
test("the events list refuses a link id that is not an id", async () => {
  expect((await req("/api/links/events?linkId=spring")).status).toBe(400);
  const res = await req(`/api/links/events?linkId=${crypto.randomUUID()}`);
  expect(res.status).toBe(200);
});
