import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES as SWEPT } from "./modules";

/**
 * No module answers a member of the business who holds no permission for it.
 *
 * **Deleting a permission guard from a shop route failed nothing.** Six
 * hundred and thirty-seven tests passed with
 * `requirePermission({ shop: ["read"] })` removed, because nothing in this
 * repository ever called a route as somebody who lacked the permission. Core
 * found the same thing about itself — twenty-one of the Users console's
 * twenty-nine gates could be deleted with the whole suite green — and grew
 * `module-gates.test.ts`. This is that property, for the modules people pay
 * for.
 *
 * `public-surface.test.ts` is the companion and asks the opposite question of
 * the same enumeration: that one checks a caller with no session at all, this
 * one a caller who is a real member of the business and simply may not do this.
 *
 * **403, not "did not succeed".** Every path here names a fictional id, so a
 * route whose guard had been deleted answers 404 from its own lookup and looks
 * exactly like one that refused. Insisting on 403 also pins the guard running
 * *before* the record is looked up — so a refusal never depends on whether the
 * record exists, and never tells an unauthorised caller whether it does.
 */
const MODULES = SWEPT;

/**
 * Routes that answer anybody, on purpose, so 403 is the wrong answer for them.
 *
 * **Overlapping with `public-surface.test.ts`'s list, and not identical to it.**
 * Its own comment used to say "the same list", which is how a sitemap route
 * added on 7 October was written down there and missed here: the two files ask
 * different questions and a route can be exempt from one and not the other.
 * `the-two-exemption-lists-are-compared` at the foot of this file pins the
 * difference, so a new entry in one file has to be answered for in both.
 */
const PUBLIC_BY_DESIGN = new Set([
  /*
   * --- pos: the counter's customer-facing screen. A device, not a user: the
   * address is the whole credential, it reads one till's current bill, and it
   * writes nothing. Reviewed in full in `public-surface.test.ts`.
   */
  "GET /api/pos/display/:token",
  "GET /pos/display/:token",
  /*
   * --- pos: the receipt printer, asking for work. A device, not a user, on the
   * same bargain: the address is the whole credential, it is gated on the
   * entitlement so a lapsed licence takes the paper away, and the three methods
   * share one URL because that is the protocol's shape. Reviewed in full in
   * `public-surface.test.ts`.
   */
  "POST /api/pos/cloudprnt/:token",
  "GET /api/pos/cloudprnt/:token",
  "DELETE /api/pos/cloudprnt/:token",
  // --- shop: a storefront is a shop window; the point is that anyone can look
  "GET /shop",
  "GET /shop/cart",
  "GET /shop/:slug",
  "GET /shop/embed.js",
  // The catalogue as a map, advertised by robots.txt. Published products only,
  // and nothing the listing page does not already show anybody.
  "GET /shop/sitemap.xml",
  // An order somebody placed, by a 24-byte token, scoped to the shop's own
  // organization as well.
  "GET /shop/orders/:token",
  // Buying, unauthenticated by nature. Rate-limited, honeypotted, and every
  // price is computed on this side — none arrives from the caller.
  "OPTIONS /api/shop/storefront/*",
  "GET /api/shop/storefront/shop",
  "GET /api/shop/storefront/products",
  "GET /api/shop/storefront/products/:slug",
  "POST /api/shop/storefront/checkout",
  "GET /api/shop/storefront/checkout/:token",
  "POST /api/shop/storefront/checkout/:token/lines",
  "POST /api/shop/storefront/checkout/:token/code",
  "PATCH /api/shop/storefront/checkout/:token",
  "POST /api/shop/storefront/checkout/:token/pay",
  "GET /api/shop/storefront/orders/:token",
  // Product images on a shop window. An id, not a secret, and that is the
  // point: the picture is the thing being advertised.
  "GET /api/shop/media/:id",
  // The shop's own logo, beside its name on a storefront that may be on
  // another domain. Only a file name a shop's settings hold is served.
  "GET /api/shop/logo/:file",
  // The file somebody paid for. A token compared in constant time, an expiry,
  // a download count, and the resolved path checked to be inside the files
  // directory before anything is streamed.
  "GET /api/shop/download/:token",

  // --- pos: the receipt a customer was handed, by the code on it.
  //
  // A till prints or shows an address; the customer photographs it and reads
  // their own receipt later without an account anywhere and without an email
  // having been typed at a counter with a queue behind it. The token in the
  // address is the whole credential — 24 bytes from the platform's own random
  // source, one receipt per token — which is exactly the bargain handing
  // somebody a piece of paper already makes. It answers one receipt and takes
  // no id that could belong to another; an unknown token is a 404.
  "GET /api/pos/r/:token",

  // --- booking: the page exists so somebody with no account can take a slot
  "GET /book",
  "GET /book/:serviceId",
  "POST /book/:serviceId",
  // A link that books without the page being public: 24-byte token.
  "GET /book/link/:token",
  "POST /book/link/:token",
  "GET /booking/embed.js",
  // Managing a booking afterwards, by a 32-byte token mailed to the customer
  // and compared in constant time.
  "GET /booking/manage/:token",
  "POST /booking/manage/:token/cancel",
  "POST /booking/manage/:token/reschedule",
  // The public booking API behind the embed. Origin-checked and rate-limited.
  "POST /api/booking",
  "OPTIONS /api/booking/*",
  // What is bookable and when. Answering these is the whole purpose of a
  // booking page, and both are checked against the business's own list of
  // allowed origins before they say anything.
  "GET /api/booking/services",
  "GET /api/booking/slots",
  // A calendar feed. The URL is the credential: a 32-byte token.
  "GET /api/booking/calendar/:token{.+\\.ics}",
  "GET /api/booking/private/:token",

  // --- links: following a short link is the product, so there is nothing to
  // authenticate. `/l/:key` sits under a prefix on this instance's own host so
  // it cannot shadow the application; the bare `/:key` is served only on a
  // domain the business proved it owns, and an unverified host answers nothing.
  "GET /l/:key",
  "POST /l/:key",
  "GET /:key",
  "POST /:key",
  // The bare custom domain, for somebody who typed the host having seen it
  // on a van. Answered only on a verified host whose owner set an address;
  // every other `/`, this instance's own front page first, is handed back.
  "GET /",
  // A business's own back end reporting a signup or a sale. The caller is their
  // server, not a person, so there is no session to hold a permission: a bearer
  // token this instance issued authenticates it, compared in constant time
  // against every business so the timing says nothing about which one matched.
  // 401 rather than 403 is correct here — the caller presented no token.
  "POST /api/links/track/lead",
  "POST /api/links/track/sale",

  // --- seo: a business's own AI agent, speaking the Model Context Protocol.
  // The same bargain as the two above and for the same reason — the caller is
  // a program, not a person at a screen, so there is no session to carry a
  // permission. A key this instance issued authenticates it, compared in
  // constant time against every business so the timing says nothing about
  // which one matched, and it resolves to exactly one. 401 rather than 403 is
  // right: this caller presented no key at all.
  "POST /api/seo/mcp",

  // --- newsletter: an unsubscribe link that needs an account is a fine
  "GET /newsletter/archive",
  "GET /newsletter/archive/:slug",
  "POST /newsletter/subscribe",
  "GET /newsletter/confirm/:token",
  /*
   * And the button behind it. The GET draws a page and writes nothing, because a
   * GET in an email is fetched by Outlook Safe Links, Proofpoint and Gmail's
   * prefetch — which confirmed subscriptions before the person saw them and filed
   * the scanner's address as the evidence. The POST is what confirms.
   */
  "POST /newsletter/confirm/:token",
  "GET /newsletter/unsubscribe/:token",
  "POST /newsletter/unsubscribe/:token",
  /*
   * Why somebody left, asked on the confirmation page after they already
   * have. The same token, no session, and it writes one optional sentence
   * against the row it names. Kept apart from the unsubscribe itself so a
   * courtesy can never break the thing that is legally load-bearing.
   */
  "POST /newsletter/unsubscribe/:token/reason",
  // Subject access and erasure, from the same footer, on the same token —
  // see privacy.ts. The token only identifies who is asking; releasing data
  // or destroying it needs a second, single-use, hashed-at-rest token mailed
  // to the address on file, which is what the two confirm steps below check.
  "GET /newsletter/privacy/:token",
  "POST /newsletter/privacy/:token",
  "GET /newsletter/privacy/confirm/:token",
  // The button on that page: the GET draws it and changes nothing, because
  // mail scanners open every link in a message.
  "POST /newsletter/privacy/confirm/:token",
  // The form itself, for somebody who followed a link to it.
  "GET /newsletter/subscribe",
  // A list's signup form, embedded inline on the business's own website. The
  // visitor filling it in is a member of nothing and must never be asked to
  // sign in — that is the whole reason the form is worth having. Answers only
  // for a public, unarchived list, only from a site the business listed,
  // rate-limited per address and honeypotted; a caught bot is answered 202
  // rather than told, because telling one teaches it to adapt.
  "GET /api/embed/newsletter/:key",
  "POST /api/embed/newsletter/:key",
  // The script that renders those forms on a third-party page. Static, carries
  // no data, and reads nothing about who asked for it.
  "GET /newsletter/embed.js",
  // Tracking. The redirect target is signed and the signature checked before
  // anyone is sent anywhere — without that this was an open redirect.
  "GET /newsletter/click/:id",
  "GET /newsletter/view/:id{.+\\.gif}",
  // The transactional send. A machine door: it takes a bearer key this
  // instance issued, not a session, so a member without the key gets the
  // same 401 a stranger does. 401 rather than 403 is correct here — the
  // caller presented no token — the same reasoning as the Links tracking
  // routes above.
  "POST /api/newsletter/transactional",
  // The provider reporting a bounce. Authenticated by an HMAC over the body's
  // signature fields under a key the business pasted from its provider;
  // anything unsigned or mis-signed gets the 404 an unknown path gets, so a
  // member's session earns nothing here either.
  "POST /newsletter/bounces/webhook",

  /**
   * --- shop: a customer's own account with the shop.
   *
   * A customer is not a user of this software and never signs in to it. They
   * have an account with the shop — a separate session, a separate cookie, a
   * separate table — precisely so that nothing they hold can be mistaken for a
   * member of staff by any route ever written. That is why these answer a
   * signed-in employee with 401 rather than letting them through: an employee's
   * session is not a customer's, whoever they are.
   *
   * What guards them:
   *
   *  - the website asking must be on the shop's own allow-list, which starts
   *    empty and therefore allows nobody;
   *  - and it must be on the same registrable domain as the instance, which is
   *    the condition that lets an ordinary `SameSite=Lax` cookie work with
   *    nothing relaxed;
   *  - signing in is rate-limited per address, and a wrong password and an
   *    unknown address are answered identically, in the same time;
   *  - the session is a row, so signing out withdraws it, and only its hash is
   *    stored — a copy of the table is not a set of working sessions.
   *
   * Every route below answers about the person asking and takes no id that
   * could belong to somebody else. The one that does take an id checks
   * ownership in the same query that fetches the row, so there is no path where
   * an early return skips it.
   */
  "OPTIONS /api/shop/account/*",
  "POST /api/shop/account/sign-up",
  "POST /api/shop/account/sign-in",
  "POST /api/shop/account/sign-out",
  "GET /api/shop/account",
  "GET /api/shop/account/orders",
  "GET /api/shop/account/subscriptions",
  "POST /api/shop/account/subscriptions/:id",
  // The link in the confirmation email: a 32-byte token, only its SHA-256
  // stored, 48 hours, one use, and the account's own password asked again.
  "GET /api/shop/account/confirm/:token",
  "POST /api/shop/account/confirm/:token",
  // --- documents: a file shared by link, optionally behind a password that is
  // hashed with Bun.password. 32-byte token.
  "GET /documents/shared/:token",
  "POST /documents/shared/:token",
  /**
   * --- documents: the drop-off point an upload link opens
   *
   * The inverse of the share page: a stranger puts a file in, and can do
   * nothing else. 32-byte token, only its SHA-256 stored, rate-limited per
   * caller and per link, disk-guarded, and bounded per link by expiry, file
   * count and total bytes — spent in the same statement that checks them.
   * Unlike the share page this surface IS entitlement-gated: a share link
   * honours a read already handed out, while an upload link would keep
   * accepting anonymous writes onto a lapsed instance's disk, so it closes
   * with the licence. To a stranger that closure reads as the same 404 an
   * unknown token gets.
   */
  "GET /documents/upload/:token",
  "POST /documents/upload/:token",

  /**
   * --- seo: the report an agency sends a client
   *
   * The client has no account and never will — they are the agency's customer,
   * not ours. The token in the address is the whole credential: 24 bytes of
   * randomness, compared in constant time against every shared report, and set
   * back to null when the agency un-shares it so a forwarded link stops
   * working. A report is not shareable at all until somebody deliberately
   * shares it.
   */
  "GET /seo-report/:token",
  // Subscriptions: the customer saving a card for automatic collection, by
  // their portal token — no session exists to hold a permission.
  "GET /portal/:token/autopay",
  "GET /portal/:token/autopay/done",
  // Subscriptions: a subscriber's own pause, resume and cancel, by the same
  // portal token — see subscriber-portal.ts for why this token is trusted
  // alone for this. The id is checked against the token's own contact in
  // the same query that finds the row, the same shape as the Shop's own
  // subscription self-service above.
  "GET /portal/:token/subscriptions",
  "POST /portal/:token/subscriptions/:id",
  // --- docs: a published documentation site is published
  "GET /docs",
  "GET /docs/:rest{.*}",
  "GET /docs/_search",
  "GET /docs/sitemap.xml",
  // Fonts and stylesheets this module ships. The name is matched against an
  // allow-list regex with an explicit `..` check, and the extension against a
  // table, so the `.+` in the pattern cannot walk out of the assets directory.
  "GET /docs/_assets/:file{.+}",
  /*
   * And the same site wherever the business moved it.
   *
   * `basePath` is a setting, and until 5 October 2026 it was stored, validated,
   * refused where it would shadow a screen — and served by nothing: every public
   * route was registered at the literal string `/docs`. A business that moved its
   * site to `/handbook` got one whose every link pointed at an address its own
   * instance did not answer.
   *
   * These two are the broadest routes in the repository, which is the price of
   * serving a path that lives in a row rather than in the source. They decline by
   * calling `next()` the moment the path is not this site's own, so the
   * application's screens, the other modules' public pages and the shell behind
   * them all still answer — the Links module claims the root the same way, for
   * the same reason, and `base-path.test.ts` pins the declining half. The paths a
   * site may not sit on are refused where the setting is written: the root, the
   * application's own prefixes, and every other module's public doorway.
   */
  "GET /:base",
  "GET /:base/:rest{.*}",
]);
const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `gates-owner-${suffix}@example.test`;
const memberEmail = `gates-member-${suffix}@example.test`;

let orgId: string;
let ownerId: string;
let memberId: string;
let memberHeaders: Headers;

beforeAll(async () => {
  const owner = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const ownerCookie = owner.headers.get("set-cookie");
  if (!ownerCookie) throw new Error("sign-up returned no session cookie");
  ownerId = owner.response.user.id;

  const org = await auth.api.createOrganization({
    body: { name: `Gate sweep ${suffix}`, slug: `gate-sweep-${suffix}` },
    headers: new Headers({
      cookie: ownerCookie,
      "content-type": "application/json",
    }),
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  /*
   * A real member holding the compiled `member` role, which carries no
   * statement for any module — an ordinary employee before anybody has given
   * them anything. Not a stranger: a stranger is refused by the session guard
   * and would prove nothing about the permission guard behind it.
   */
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

test("no module answers a member who holds no permissions", async () => {
  const answered: string[] = [];
  let checked = 0;

  for (const [name, mod] of Object.entries(MODULES)) {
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

      // Fictional ids throughout: a refusal must not depend on the record
      // existing, and this is what makes the 403 assertion meaningful.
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
  expect(checked).toBeGreaterThan(100);
  // Named rather than counted, so a regression says which door opened.
  expect(answered).toEqual([]);
}, 180_000);

/**
 * The two exemption lists, compared rather than assumed equal.
 *
 * This file and `public-surface.test.ts` enumerate the same routes and ask
 * different questions of them — a stranger with no session there, a member of
 * the business who holds no permissions here — so each keeps its own list of
 * routes that answer anybody on purpose. The lists mostly agree, which is how
 * one of them came to describe itself as "the same list", and how a new public
 * route came to be reviewed in one file and missed in the other.
 *
 * So the difference is pinned, with a reason per entry. Adding a public route
 * now fails here until somebody has decided about it in both places, and the
 * failure says which direction the drift went.
 */
test("the two exemption lists differ only where somebody said why", async () => {
  const { PUBLIC_BY_DESIGN: SURFACE } = await import("./public-routes");

  /*
   * Authenticated by a key this business issued rather than by a session. A
   * stranger is refused by that key check, so the surface sweep needs no entry;
   * a member who holds no permissions is refused by it too, and the answer is
   * the key check's, not a 403.
   */
  const keyed = [
    "POST /api/links/track/lead",
    "POST /api/links/track/sale",
    "POST /api/newsletter/transactional",
    "POST /api/seo/mcp",
  ];
  /*
   * A CORS preflight. It carries no credentials by definition — the browser
   * strips them — so it has nothing to refuse and answers the same to everyone.
   */
  const preflight = ["OPTIONS /api/embed/newsletter/:key"];

  const hereOnly = [...PUBLIC_BY_DESIGN].filter((r) => !SURFACE.has(r)).sort();
  const thereOnly = [...SURFACE].filter((r) => !PUBLIC_BY_DESIGN.has(r)).sort();

  expect(hereOnly).toEqual([...keyed].sort());
  expect(thereOnly).toEqual([...preflight].sort());
  // And neither list has quietly emptied, which would make both sides agree.
  expect(PUBLIC_BY_DESIGN.size).toBeGreaterThan(80);
  expect(SURFACE.size).toBeGreaterThan(80);
});
