import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { registerForTest } from "@sentrello/module-sdk";
import proCore from "./index";

/**
 * No Pro package answers a member of the business who holds no permission.
 *
 * **Deleting `requirePermission({ links: ["read"] })` failed nothing.** A
 * hundred and forty tests passed with it gone, because nothing here had ever
 * called a route as somebody who lacked the permission — so every gate in
 * every Pro package was held by nothing at all.
 *
 * Core found the same about itself (twenty-one of twenty-nine gates deletable
 * with the suite green) and Modules the same again today. This is that
 * property for the packages a Pro licence pays for.
 *
 * **A member, not a stranger.** A stranger is refused by the session guard and
 * proves nothing about the permission guard behind it.
 *
 * **403, not "did not succeed".** Every path names a fictional id, so a route
 * whose guard had gone answers 404 from its own lookup and looks exactly like
 * one that refused. Insisting on 403 also pins the guard running *before* the
 * record is looked up — a refusal never depends on whether the record exists,
 * and never tells an unauthorised caller whether it does.
 *
 * The siblings are loaded at run time for the reason `tenancy.test.ts` gives:
 * a static cross-package import emits build output into their source trees.
 */
type Loaded = Parameters<typeof registerForTest>[0];
const sibling = async (name: string): Promise<Loaded> =>
  (
    (await import(`${import.meta.dir}/../../${name}/src/index.ts`)) as {
      default: Loaded;
    }
  ).default;

let PACKAGES: Record<string, Loaded>;

/**
 * Routes that answer anybody, on purpose — they have no session to check, so
 * 403 is the wrong answer for them. Kept in step with
 * `public-surface.test.ts`, which asks the opposite question of the same
 * enumeration.
 */
const PUBLIC_BY_DESIGN = new Set([
  // A customer paying their own invoice from the portal link they were sent.
  // The 32-byte token is the whole credential, compared in constant time, and
  // it is checked against *that* invoice — a valid token cannot pay somebody
  // else's.
  "POST /portal/:token/pay/:invoiceId",
  // An outside system starting a webhook-triggered automation. The secret in
  // the URL is the whole credential, compared in constant time; wrong id,
  // wrong secret, paused and missing all answer the same 404, and the route
  // is rate-limited per caller and per automation.
  "POST /api/workflows/hooks/:id/:secret",

  /*
   * The siblings' public routes, with the reasons their own
   * `public-surface.test.ts` files record. Copied rather than referenced
   * because the two lists answer different questions and one shrinking must
   * not quietly shrink the other.
   */
  // The redirect on this instance's own host, under a prefix so it cannot
  // shadow the application. There is nothing to authenticate: following a
  // link is the product.
  "GET /l/:key",
  "POST /l/:key",
  // The same on a domain the business verified. Unverified hosts are not
  // served at all, so this cannot answer for a domain nobody proved they own.
  "GET /:key",
  "POST /:key",
  // A business's own back end reporting a signup or a purchase. The caller is
  // their server, and a bearer token this instance issued is what
  // authenticates it — compared in constant time across every business, so the
  // timing says nothing about which one matched.
  "POST /api/links/track/lead",
  "POST /api/links/track/sale",
  // The page a customer opens to see a job. No session and no permission: the
  // token is the credential, under a prefix of its own so it cannot shadow
  // anything.
  "GET /p/:token",
]);
const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `progates-owner-${suffix}@example.test`;
const memberEmail = `progates-member-${suffix}@example.test`;

let orgId: string;
let ownerId: string;
let memberId: string;
let memberHeaders: Headers;

beforeAll(async () => {
  PACKAGES = {
    "pro-core": proCore as unknown as Loaded,
    projects: await sibling("pro-projects"),
    accounting: await sibling("pro-accounting"),
  };

  const owner = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const ownerCookie = owner.headers.get("set-cookie");
  if (!ownerCookie) throw new Error("sign-up returned no session cookie");
  ownerId = owner.response.user.id;

  const org = await auth.api.createOrganization({
    body: { name: `Pro gates ${suffix}`, slug: `pro-gates-${suffix}` },
    headers: new Headers({
      cookie: ownerCookie,
      "content-type": "application/json",
    }),
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  // The compiled `member` role, which carries no statement for any package —
  // an ordinary employee before anybody has given them anything.
  const member = await signUpAsOwner({
    email: memberEmail,
    password: "correct-horse-battery-staple",
    name: "An Employee",
  });
  const memberCookie = member.headers.get("set-cookie");
  if (!memberCookie) throw new Error("sign-up returned no session cookie");
  memberId = member.response.user.id;
  memberHeaders = new Headers({
    cookie: memberCookie,
    "content-type": "application/json",
  });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId: memberId,
    role: "member",
    baseRole: "member",
    createdAt: new Date(),
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: memberHeaders,
  });
}, 120_000);

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.session)
    .where(inArray(schema.session.userId, [ownerId, memberId]));
  await db
    .delete(schema.account)
    .where(inArray(schema.account.userId, [ownerId, memberId]));
  await db
    .delete(schema.user)
    .where(inArray(schema.user.id, [ownerId, memberId]));
});

test("no Pro package answers a member who holds no permissions", async () => {
  const answered: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(PACKAGES)) {
    const app = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string }[];
      request: (url: string, init?: RequestInit) => Promise<Response>;
    };

    const seen = new Set<string>();
    for (const route of app.routes ?? []) {
      // `ALL` entries are the middleware Hono records beside each route.
      if (route.method === "ALL") continue;
      const key = `${route.method} ${route.path}`;
      if (seen.has(key) || PUBLIC_BY_DESIGN.has(key)) continue;
      seen.add(key);
      checked += 1;

      const path = route.path
        .replace(/:[A-Za-z]+\{[^}]*\}/g, "nothing")
        .replace(/:[A-Za-z]+/g, "nothing")
        .replace(/\*/g, "nothing");
      const res = await app.request(`http://localhost${path}`, {
        method: route.method,
        headers: memberHeaders,
        ...(route.method === "GET" || route.method === "DELETE"
          ? {}
          : { body: "{}" }),
      });
      if (res.status !== 403) {
        answered.push(`${name}: ${key} -> ${res.status}`);
      }
    }
  }

  // Asserted so an enumeration that quietly returns nothing cannot pass as
  // "every route refused".
  expect(checked).toBeGreaterThan(40);
  // Named rather than counted, so a regression says which door opened.
  expect(answered).toEqual([]);
}, 180_000);
