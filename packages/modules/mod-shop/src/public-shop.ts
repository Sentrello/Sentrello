import { db, schema, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import type { RouteContext } from "@sentrello/module-sdk";
import {
  callerKey,
  corsHeaders,
  originAllowed,
  rateLimit,
} from "@sentrello/module-sdk";
import { shopSettings } from "./schema";
import { settingsFor } from "./settings";

/**
 * Which shop a public request belongs to, and whether it may be answered.
 *
 * The origin decides. A storefront says where it is calling from, and the shop
 * that listed that site is the shop being asked — which is both the honest
 * answer and the one that keeps working if this ever runs more than one
 * business per instance.
 *
 * Falling back to "the only organization here" covers the ordinary
 * self-hosted case, where somebody is calling from the instance's own pages
 * and has listed nothing at all.
 */

export interface PublicShop {
  orgId: string;
  headers: Record<string, string>;
}

/**
 * The organization whose shop lists this origin.
 *
 * Asked with `originAllowed`, the rule that then decides whether the request
 * is answered, rather than a second spelling of it. The copy that lived here
 * matched a wildcard only one level down and never the site itself, and read
 * stored entries as exact strings — so `*.example.com` found the shop for
 * `shop.example.com` and not for `example.com` or `eu.shop.example.com`,
 * though the rule beside it allowed all three. Nothing was being narrowed on
 * purpose: on an instance with one shop the fallback below hid the miss, and
 * on one with two the storefront was a 404 for a site its owner had listed.
 *
 * A shop with an empty list is skipped. It lists nothing, and the rule would
 * otherwise count it a match for the instance's own pages.
 */
async function byOrigin(
  origin: string,
  requestUrl: string,
): Promise<string | null> {
  // Every shop's list is read and matched here, which is one row on a
  // self-hosted instance. A hosted tier with thousands of shops wants this
  // pushed into the query instead.
  const rows = (await db.execute(
    sql`select organization_id, allowed_origins from shop.settings
        where jsonb_array_length(coalesce(allowed_origins, '[]'::jsonb)) > 0`,
  )) as unknown as { organization_id: string; allowed_origins: string[] }[];

  // An origin is present, so the kind asked cannot change the answer.
  const listing = rows.filter(
    (row) =>
      originAllowed(origin, row.allowed_origins, "write", requestUrl).allowed,
  );

  // Two shops listing the same site is a misconfiguration, and guessing
  // between them would send somebody's order to the wrong business.
  return listing.length === 1 ? (listing[0]?.organization_id ?? null) : null;
}

/**
 * The only shop on this instance, for a request with no Origin to go on.
 *
 * A browser navigating to `/shop` sends no Origin header, so the shop has to
 * be found some other way. The one that has been set up is the answer: asking
 * for the only *organization* instead breaks the moment an instance has a
 * second one for any reason at all, and the failure is a storefront that has
 * quietly become a 404.
 */
export async function soleShop(): Promise<string | null> {
  const configured = (await db.execute(
    sql`select organization_id from shop.settings limit 2`,
  )) as unknown as { organization_id: string }[];
  if (configured.length === 1) return configured[0]?.organization_id ?? null;

  const rows = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .limit(2);
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
}

/**
 * Whether this caller may be answered at all, and the headers to answer with.
 *
 * A refused origin is a 404 rather than a 403: a shop that says "not allowed"
 * to an unlisted site has confirmed the shop exists and can be looked for
 * somewhere else.
 *
 * **A read is not a write, and this asked the strict question of both.** A
 * browser sends no `Origin` on a top-level navigation and none on a
 * same-origin GET — the header goes on cross-origin requests and on writes. So
 * the moment a shop listed the website it also sells from, every GET with no
 * `Origin` was an unlisted caller: the storefront the instance serves itself
 * answered 404 to somebody typing its address, and a server-side fetch from the
 * business's own site answered 404 too. Nothing was protected by either —
 * these pages show what the storefront shows to anybody, and a script can send
 * whatever `Origin` it likes.
 *
 * A write stays strict. That is a state-changing call made with a key out of
 * somebody's page source, which is what the allow-list is for.
 *
 * Booking had this bug and fixed it on 2026-09-29, which is where `kind` comes
 * from; the Shop kept it for another three days. Read a fix as landing on the
 * place it was found, not on the pattern.
 */
export async function publicShop(c: RouteContext): Promise<PublicShop | null> {
  const origin = c.req.header("origin") ?? "";
  const orgId =
    (origin ? await byOrigin(origin, c.req.url) : null) ?? (await soleShop());
  if (!orgId) return null;

  const settings = await settingsFor(orgId);

  /*
   * From the method rather than from a parameter at each call.
   *
   * Eleven routes go through here and a twelfth is one `ctx.app.get` away. A
   * parameter is a thing to remember on the day somebody adds a page, and this
   * bug is what forgetting looks like: no error, no log, a 404 that reads
   * exactly like an unlisted caller.
   */
  const reading = c.req.method === "GET" || c.req.method === "HEAD";
  const decision = originAllowed(
    origin,
    settings.allowedOrigins,
    reading ? "read" : "write",
    // The instance's own pages are judged by the rule rather than beside it.
    // `sameOrigin` lived here, privately, and compensated for the rule outside
    // the rule — so booking, the newsletter's form and a CRM form, which had no
    // copy of it, refused an instance that named itself. It is in the SDK now.
    c.req.url,
  );
  if (!decision.allowed) return null;
  return { orgId, headers: corsHeaders(decision.echo) };
}

/**
 * The same, for the doors a stranger buys through.
 *
 * A shop put away under Modules has been switched off by its owner, and a
 * storefront that keeps taking orders after that puts them where nobody can
 * see them — the sidebar no longer has the section. Browsing, the basket and
 * the checkout all go through here; a receipt somebody was already sent does
 * not, because that page is theirs rather than the shop's.
 *
 * Only a deliberate "off" closes it. A module the licence grants and nobody
 * has set up yet behaves exactly as it did.
 */
export async function openShop(c: RouteContext): Promise<PublicShop | null> {
  const found = await publicShop(c);
  if (!found) return null;
  return (await putAway(found.orgId, "shop")) ? null : found;
}

export { shopSettings };

/** Buying is unauthenticated, so it gets the same guards as forms and booking. */
const PUBLIC_LIMIT = 30;
const PUBLIC_WINDOW_MS = 60_000;

/**
 * Too many public requests from one caller, across the whole storefront.
 *
 * Here rather than in `storefront-api.ts`, where it was, because it was
 * reaching only half the storefront. The browsing and basket routes live in
 * that file and were limited; the public payment step and the receipt lookup
 * live in `orders-api.ts` and were not — a sibling file on the same surface,
 * so a flood simply used the other door. Taking a payment is the most
 * expensive thing an unauthenticated caller can ask this instance to do.
 *
 * One counter for the lot, which is the point: the limit is about a caller,
 * not about a route.
 *
 * Who is asking comes from `callerKey`, which is the SDK's one answer to
 * that question. This file had its own, keyed on `x-forwarded-for`, and nginx
 * sets that with `$proxy_add_x_forwarded_for` — it *appends* the real address
 * to whatever the client sent, so the value starts with text the caller
 * chose, and a fresh one each request was a fresh budget each request.
 */
export function limited(c: RouteContext): boolean {
  // `.allowed`, and that is the whole bug this once had: `rateLimit` returns
  // `{ allowed, retryAfterSeconds }`, so `!rateLimit(...)` negates an object
  // that is always truthy and is therefore always false. Every one of these
  // routes was unlimited, and nothing said so — the call was there, the
  // constants were there, and the guard never fired once.
  return !rateLimit(`shop:${callerKey(c)}`, PUBLIC_LIMIT, PUBLIC_WINDOW_MS)
    .allowed;
}
