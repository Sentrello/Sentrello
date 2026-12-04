import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, db, eq, isNull, sql } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { dayIn, dayOf } from "@sentrello/db/day";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, Next, RouteContext } from "@sentrello/module-sdk";
import { rateLimit, secrets } from "@sentrello/module-sdk";
import { readAgent } from "./agent";
import { safeDestination, variantFor, withUtm } from "./safety";
import { clicks, domains, link as linkTable } from "./schema";
import { clientAddress, configFor, placeOf, visitorHash } from "./visitors";
import { fanOut } from "./webhooks";

/**
 * The public half: somebody follows a link.
 *
 * The only route in this module a stranger reaches, and the only one that has
 * to be fast — a redirect that takes half a second is a redirect people
 * abandon. Everything it does is one indexed lookup, one insert and a 302.
 *
 * It is deliberately not clever about failure. A link that cannot be found is
 * a 404 on the business's own domain, not a redirect to us; a click that
 * cannot be recorded still redirects, because the visitor did nothing wrong
 * and losing one row is better than losing the customer.
 */
export function registerRedirect(ctx: ModuleContext) {
  /**
   * On a lapsed licence these decline rather than answer.
   *
   * The rest of the module answers 404 per request the moment the licence
   * goes, but `/:key` matches every single-segment path on the instance — a
   * 404 gate there would swallow `/healthz` and the application's own
   * screens. Declining via `next()` is the same falling-through an instance
   * that never loaded this bundle would do, applied to all four routes so
   * the two spellings of the same redirect cannot drift apart.
   */
  const lapsed = () => !ctx.entitled({ module: "links" });

  /**
   * On this instance's own host, under a prefix.
   *
   * `/:key` at the root would shadow the application — every screen the SPA
   * serves is a path, and a business that made a link called `settings` would
   * take the settings page away from itself. The Docs module learned this the
   * hard way and moved its own screen instead; here the public side is the one
   * that can afford a prefix, because the short links worth having are on the
   * business's own domain anyway.
   */
  ctx.app.get("/l/:key", async (c: RouteContext, next: Next) =>
    lapsed() ? next() : follow(c, null),
  );

  /**
   * On a domain the business pointed at this instance, at the root.
   *
   * Matched last, and only when the host is one somebody verified. Anything
   * else falls through to the application, which is what keeps this from
   * eating the product's own routes on the instance's own host.
   */
  ctx.app.get("/:key", async (c: RouteContext, next: Next) => {
    if (lapsed()) return next();
    const domain = await verifiedDomain(c);
    if (!domain) return next();
    return follow(c, domain);
  });

  /**
   * The password gate.
   *
   * A form rather than HTTP basic auth: basic auth cannot be styled, cannot
   * say which link it is protecting, and is remembered by the browser for the
   * whole host — which on a custom domain means one password unlocking every
   * link the business has.
   */
  ctx.app.post("/l/:key", async (c: RouteContext, next: Next) =>
    lapsed() ? next() : follow(c, null),
  );
  ctx.app.post("/:key", async (c: RouteContext, next: Next) => {
    if (lapsed()) return next();
    const domain = await verifiedDomain(c);
    if (!domain) return next();
    return follow(c, domain);
  });

  /**
   * The bare domain, which somebody types having seen it on a van.
   *
   * `domains.rootUrl` was validated, stored and offered on the settings
   * screen from the day this module was written, and no route read it — so
   * the field took an address, saved it, said nothing, and the host went on
   * answering with whatever the instance serves at `/`. A settings field that
   * changes no behaviour is worse than an absent one: it reads as done.
   *
   * Only on a host somebody verified, and only when they set an address.
   * Anything else hands the request back, which on this instance's own host
   * is the application's front page and has to stay that way.
   */
  ctx.app.get("/", async (c: RouteContext, next: Next) => {
    if (lapsed()) return next();
    const domain = await verifiedDomain(c);
    const root = domain ? safeDestination(domain.rootUrl) : null;
    return root ? c.redirect(root, 302) : next();
  });
}

/**
 * The custom domain this request arrived on, if it is one somebody verified.
 *
 * Null covers both "not a custom domain" and "a hostname nobody proved they
 * own", which are the same answer to the only question the caller asks.
 */
async function verifiedDomain(c: RouteContext): Promise<Domain | null> {
  const host = hostOf(c);
  if (!host) return null;
  const [domain] = await db
    .select()
    .from(domains)
    .where(and(eq(domains.host, host), sql`${domains.verifiedAt} is not null`))
    .limit(1);
  return domain ?? null;
}

type Domain = typeof domains.$inferSelect;
type Link = typeof linkTable.$inferSelect;

function hostOf(c: RouteContext): string | null {
  const host = c.req.header("host") ?? "";
  return host.split(":")[0]?.toLowerCase() || null;
}

async function follow(c: RouteContext, domain: Domain | null) {
  const key = c.req.param("key") ?? "";
  if (!key) return c.notFound();

  const [found] = await db
    .select()
    .from(linkTable)
    .where(
      and(
        eq(linkTable.key, key),
        domain ? eq(linkTable.domainId, domain.id) : isNull(linkTable.domainId),
      ),
    )
    .limit(1);

  if (!found || found.archivedAt) {
    const fallback = domain?.notFoundUrl
      ? safeDestination(domain.notFoundUrl)
      : null;
    return fallback ? c.redirect(fallback, 302) : c.notFound();
  }

  /**
   * Expired is not missing.
   *
   * A business that ran a sale wants the poster still on the wall to say the
   * sale is over, not to look broken. Where they have said nothing, an expired
   * link is a 410 — gone, which is what it is, and which search engines
   * understand as "stop asking".
   */
  /*
   * "Stops working on the 15th" means on the business's 15th.
   *
   * The date comes from a date input and is stored as midnight UTC, so comparing
   * it with the clock retired the link at eight the evening before in New York —
   * a poster and a printed QR code dead a day early, in the first market. The
   * timezone is only looked up when a link has an expiry at all, which keeps the
   * ordinary redirect at the two queries it already costs.
   */
  /*
   * The business's today, worked out once for everything that needs a day.
   *
   * The expiry needed it and the A/B test window needed it too, and the second
   * one was comparing days with the clock instead. Looked up only when the link
   * actually has a dated thing on it, which keeps an ordinary redirect at the
   * queries it already costs.
   */
  const datedAtAll =
    found.expiresAt !== null ||
    (found.testVariants !== null && found.testVariants.length > 0);
  const today = datedAtAll
    ? dayIn(new Date(), await timezoneFor(found.organizationId))
    : null;

  if (found.expiresAt && today) {
    if (today.getTime() >= dayOf(found.expiresAt).getTime()) {
      const after = safeDestination(found.expiredUrl);
      if (after) return c.redirect(after, 302);
      return c.text("This link has expired.", 410);
    }
  }

  if (found.password) {
    const given = await passwordFrom(c);
    if (!matches(found.password, given)) {
      /*
       * Counted on the wrong answer only.
       *
       * The comparison is constant time, so the password does not leak a
       * character at a time — and a link password is a short shared word, so
       * unlimited guesses crack it anyway. Nothing was counting them.
       *
       * Only the wrong ones, which is the point: somebody who knows the
       * password can open their link as often as they like, and only guessing
       * costs anything. Keyed per link as well as per caller, so one person
       * working on one link cannot shut the others.
       */
      const tries = rateLimit(
        `link-password:${clientAddress(c.req.raw.headers) ?? "local"}:${key}`,
        10,
        60_000,
      );
      if (!tries.allowed) {
        return c.html(gate(key, true), 429);
      }
      return c.html(gate(key, given !== null), given !== null ? 401 : 200);
    }
  }

  const agent = readAgent(c.req.header("user-agent") ?? null);
  const address = clientAddress(c.req.raw.headers);
  const config = await configFor(found.organizationId);
  const hash = await visitorHash(
    found.organizationId,
    address,
    c.req.header("user-agent") ?? null,
    config.windowDays,
  );
  const place = placeOf(c.req.raw.headers, address);

  const destination = destinationFor(found, agent, hash, place, today);
  if (!destination) return c.text("This link has nowhere to go.", 410);

  const clickId = randomBytes(16).toString("base64url");
  await recordClick(c, found, agent, hash, clickId, destination, place, {
    // Only where the business chose to keep it, and a nightly job clears it
    // once it is older than the window they set.
    address: config.storeAddresses ? address : null,
  });

  const finalUrl = withConversionId(destination, found, clickId);

  /**
   * What a chat window draws, when the business has said what it should be.
   *
   * `previewTitle`, `previewDescription` and `previewImageUrl` were
   * validated and stored from the first commit and served to nobody: every
   * caller got a 302, so a link pasted into a chat drew the destination's own
   * card — exactly what would have happened with no shortener at all. The
   * design note said **built**, which made it a false claim rather than a
   * missing feature.
   *
   * The reason it has to be served here is that a card is drawn by whatever
   * fetched the link, and that fetcher never follows the redirect to read
   * tags off the destination. So the robot gets HTML carrying the tags, and a
   * person still gets the 302 a line below — one branch, decided by what
   * asked. The HTML redirects too, by refresh and by a link, because
   * `readAgent` calls `curl` a robot and a person running `curl` should still
   * arrive somewhere.
   *
   * A link with none of the three set falls straight through, on purpose:
   * an empty card is worse than the destination's own.
   */
  if (agent.device === "bot" && hasPreview(found)) {
    return c.html(unfurl(arrivedAt(c, domain), finalUrl, found), 200);
  }

  /**
   * Cloaking shows the destination in a frame instead of navigating.
   *
   * Kept because a business that has printed a short link on packaging wants
   * that address to stay in the bar. It is off by default and always will be:
   * it breaks the back button, hides the real address from the visitor, and is
   * exactly the shape of a phishing page — which is why the frame is given
   * nothing to talk back with.
   */
  if (found.cloak) {
    return c.html(frame(finalUrl, found), 200);
  }

  /*
   * "Let search engines index this link" is off by default, and the redirect
   * is the response almost every click gets, so it has to say so here as well
   * as on the two HTML pages above.
   */
  if (!found.indexable) c.header("X-Robots-Tag", "noindex");
  return c.redirect(finalUrl, 302);
}

/**
 * Where this particular visitor goes.
 *
 * In order: the phone they are holding, the country they are in, the arm of a
 * test they belong to, and otherwise the link's own destination. Device first
 * because it is the most specific — a business that set an iOS link meant it
 * even for a visitor in a country it also has a rule for.
 */
function destinationFor(
  found: Link,
  agent: ReturnType<typeof readAgent>,
  hash: string | null,
  place: { country: string | null },
  /** The business's today, when this link has anything dated on it. */
  today: Date | null,
): string | null {
  if (agent.os === "iOS") {
    const ios = safeDestination(found.iosUrl);
    if (ios) return withUtm(ios, found);
  }
  if (agent.os === "Android") {
    const android = safeDestination(found.androidUrl);
    if (android) return withUtm(android, found);
  }

  if (place.country && found.geo) {
    const somewhere = safeDestination(found.geo[place.country]);
    if (somewhere) return withUtm(somewhere, found);
  }

  if (found.testVariants && found.testVariants.length > 0) {
    /*
     * The timezone is only looked up when there is a test to decide, the same
     * way the expiry above only looks it up when there is an expiry — an
     * ordinary redirect stays at the queries it already costs.
     */
    /*
     * A test that is not on falls through to the link's ordinary destination. It
     * must not refuse: the first version of this returned early when the window
     * was shut, which would have broken every link whose test had finished.
     */
    if (today && running(found, today)) {
      const chosen = variantFor(found.testVariants, hash ?? found.id);
      if (chosen) {
        const safe = safeDestination(chosen);
        if (safe) return withUtm(safe, found);
      }
    }
  }

  const base = safeDestination(found.url);
  return base ? withUtm(base, found) : null;
}

/**
 * Whether a test is on today — which is what this always said and did not do.
 *
 * "Test runs from" and "Until" are both `type="date"` controls, so each end is a
 * day somebody picked, stored as midnight UTC. This compared them with the clock,
 * so a test ending on the 15th stopped at the first second of the 15th and its
 * last day never ran, and one starting on the 10th began on the evening of the
 * 9th in New York.
 *
 * The expiry check at the top of this file was already written this way, with the
 * reasoning spelled out beside it — a poster and a printed QR code dead a day
 * early, in the first market. The test window was the half of the same file that
 * never got it.
 *
 * Both ends inclusive, because the fields read as a range a person types: a test
 * that runs from the 10th until the 15th runs on both.
 */
/*
 * Exported for its own test. The arithmetic is the part that was wrong, and once
 * the day is passed in this is pure — so it is asked directly rather than through
 * a link row, an organization and a redirect.
 */
export function running(found: Link, today: Date): boolean {
  if (found.testStartedAt && dayOf(found.testStartedAt) > today) return false;
  if (found.testEndsAt && dayOf(found.testEndsAt) < today) return false;
  return true;
}

/**
 * The click's own id, handed to the destination.
 *
 * This is the whole of the attribution chain: the business's site keeps it,
 * and hands it back when the visitor signs up or buys. Added as a query
 * parameter because it has to survive a redirect into somebody else's
 * application, and there is nowhere else for it to live.
 *
 * Only on links that asked for it. A link that is not tracking conversions has
 * no business adding a parameter to the destination's address bar.
 */
function withConversionId(url: string, found: Link, clickId: string): string {
  if (!found.trackConversion) return url;
  const parsed = new URL(url);
  parsed.searchParams.set("sr_id", clickId);
  return parsed.toString();
}

async function recordClick(
  c: RouteContext,
  found: Link,
  agent: ReturnType<typeof readAgent>,
  hash: string | null,
  clickId: string,
  destination: string,
  place: { country: string | null; region: string | null; city: string | null },
  keep: { address: string | null },
): Promise<void> {
  const referer = c.req.header("referer") ?? null;

  try {
    await db.insert(clicks).values({
      organizationId: found.organizationId,
      linkId: found.id,
      clickId,
      visitorHash: hash,
      visitorIp: keep.address,
      country: place.country,
      region: place.region,
      city: place.city,
      device: agent.device,
      browser: agent.browser,
      os: agent.os,
      /*
       * The site, not the page on it.
       *
       * `referer_url` kept the whole referring URL for the full click
       * window — 730 days — and nothing in this repository ever read it
       * back. Analytics groups by host, which is the question a business
       * actually asks: where is my traffic coming from. The rest of a
       * referring URL is the part most likely to carry a person in it — a
       * profile path, a search they typed, a token in a query string — and
       * it was outside the retention policy's reach and outside
       * `/api/links/forget`. Collecting it stopped on 2026-09-27.
       */
      referer: referer ? hostOfUrl(referer) : null,
      // A printed code says so in the address; there is no other way to tell
      // it from somebody typing the same link.
      trigger: c.req.query("qr") === "1" ? "qr" : "link",
      variantUrl: destination,
    });
  } catch (err) {
    /**
     * A click that cannot be recorded still redirects.
     *
     * The visitor did nothing wrong, and losing one row from a report is
     * better than losing the customer. Logged rather than swallowed, because a
     * table that has silently stopped filling is its own kind of incident.
     */
    console.error(`[links] click not recorded: ${(err as Error).message}`);
  }

  /**
   * Tell whoever asked to be told.
   *
   * Queued, not sent — the send happens off this path, with its own retries,
   * because a visitor mid-redirect must never wait on somebody else's webhook
   * receiver. What goes out is what the business could read off its own
   * screens: never the visitor's address or hash. And its own try, because a
   * webhook that cannot be queued must not cost the click row above it, nor
   * the redirect.
   */
  try {
    await fanOut(found.organizationId, "click", {
      linkId: found.id,
      key: found.key,
      externalId: found.externalId,
      clickId,
      trigger: c.req.query("qr") === "1" ? "qr" : "link",
      destination,
      country: place.country,
      device: agent.device,
      browser: agent.browser,
      os: agent.os,
      referer: referer ? hostOfUrl(referer) : null,
      at: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[links] click not fanned out: ${(err as Error).message}`);
  }
}

function hostOfUrl(value: string): string | null {
  try {
    return new URL(value).hostname.slice(0, 190);
  } catch {
    return null;
  }
}

/** The password somebody typed, from a form or a query string. */
async function passwordFrom(c: RouteContext): Promise<string | null> {
  if (c.req.method === "POST") {
    const form = await c.req
      .parseBody()
      .catch(() => ({}) as Record<string, unknown>);
    // Text or a 400: a file sent as the password was quietly a wrong one.
    return asTextOrNothing(form.password, "password");
  }
  return null;
}

/**
 * Compared in constant time, on the opened value.
 *
 * A link password is a shared word, and businesses reuse words. Comparing with
 * `===` leaks how much of it is right to anybody who can time a request.
 */
function matches(sealed: string, given: string | null): boolean {
  if (given === null) return false;
  let expected: string;
  try {
    expected = secrets.open(sealed);
  } catch {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length) {
    // Still compare something, so the answer does not arrive faster for a
    // password of the wrong length.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** The gate, as a page with nothing on it but a box. */
function gate(key: string, wrong: boolean): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>This link is protected</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}
  /* A standalone page on the customer's own short domain, with no stylesheet
     of ours behind it and one committed look. The platform
     rule is that light lifts with a shadow and dark lifts with the surface;
     this page is only ever light — background, ink and surface are all
     written here explicitly — so a soft shadow on white is the rule followed,
     not skipped. If a dark theme is ever added to this gate, the shadow stops
     being right on the same day and both halves have to be defined here. */
  /* ui-drift-ignore: one committed light look, stated in full just above */
  form{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.1);max-width:22rem;width:100%}
  h1{font-size:1.1rem;margin:0 0 .5rem}
  p{margin:0 0 1rem;color:#475569}
  input,button{width:100%;padding:.6rem .75rem;border-radius:8px;font:inherit;box-sizing:border-box}
  input{border:1px solid #cbd5e1;margin-bottom:.75rem}
  button{border:0;background:#0f172a;color:#fff;cursor:pointer}
</style></head>
<body><form method="post">
<h1>This link is protected</h1>
<p>${wrong ? "That was not the password. Try again." : "Enter the password to continue."}</p>
<input type="password" name="password" autofocus aria-label="Password">
<button type="submit">Continue</button>
</form></body></html>`;
}

/**
 * The address the visitor's browser actually asked for.
 *
 * A custom domain reaches this instance through a reverse proxy, and by the
 * time the request is here it is plain http on some internal port. `c.req.url`
 * says so, and a card quoting `http://` under an https link looks broken in
 * exactly the place a business is showing the link off.
 *
 * Only on a verified domain, whose Host was matched against the table before
 * anything was served. On the instance's own `/l/` path the Host is whatever
 * the caller sent, so the card names the configured address instead.
 */
function arrivedAt(c: RouteContext, domain: Domain | null): string {
  const url = new URL(c.req.url);
  if (!domain) return `${baseUrl()}${url.pathname}${url.search}`;
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto === "http" || proto === "https") url.protocol = `${proto}:`;
  return url.toString();
}

/** Whether the business has said anything about how this link should look. */
function hasPreview(found: Link): boolean {
  return Boolean(
    found.previewTitle || found.previewDescription || found.previewImageUrl,
  );
}

/**
 * The card a chat window, a search engine or a social site draws.
 *
 * Open Graph, because it is the one vocabulary all of them read — Twitter's
 * own tags fall back to it, so the single extra line here is `twitter:card`,
 * which decides between a thumbnail and a banner and has no `og:` spelling.
 *
 * The address on the card is the short link itself, not the destination. It
 * is what somebody pasted and what they will see under the card, and putting
 * the destination there would show a tracking URL with `sr_id` in it.
 */
function unfurl(shortUrl: string, destination: string, found: Link): string {
  const tag = (property: string, content: string | null) =>
    content
      ? `<meta property="${property}" content="${escapeHtml(content)}">`
      : "";
  const title = found.previewTitle ?? found.url;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${found.indexable ? "" : '<meta name="robots" content="noindex">'}
<title>${escapeHtml(title)}</title>
${tag("og:title", title)}
${tag("og:description", found.previewDescription)}
${tag("og:image", found.previewImageUrl)}
${tag("og:url", shortUrl)}
<meta property="og:type" content="website">
<meta name="twitter:card" content="${found.previewImageUrl ? "summary_large_image" : "summary"}">
${found.previewDescription ? `<meta name="description" content="${escapeHtml(found.previewDescription)}">` : ""}
<meta http-equiv="refresh" content="0;url=${escapeHtml(destination)}">
</head><body>
<a href="${escapeHtml(destination)}">Continue</a>
</body></html>`;
}

/**
 * The cloaked frame.
 *
 * Sandboxed, with `allow-same-origin` deliberately absent from anything that
 * would let the framed page reach back into this one, and `referrer` withheld
 * so the destination is not told which short link sent the visitor.
 */
function frame(url: string, found: Link): string {
  const title = escapeHtml(found.previewTitle ?? "");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
${found.indexable ? "" : '<meta name="robots" content="noindex">'}
<title>${title}</title>
<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body>
<iframe src="${escapeHtml(url)}" sandbox="allow-forms allow-scripts allow-popups allow-top-navigation-by-user-activation" referrerpolicy="no-referrer"></iframe>
</body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
