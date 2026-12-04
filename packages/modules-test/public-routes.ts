/**
 * The public surface, as a list two guards read.
 *
 * It lived inside `public-surface.test.ts` until a second guard needed it —
 * `public-body-limits.test.ts`, which asks that each of these that takes a body
 * says how much it takes. A `.test.ts` cannot be imported for one constant
 * without its tests running twice, and this one takes three minutes.
 */

/**
 * Reachable without a session on purpose, and what stands in for one.
 *
 * Token lengths are the entropy actually minted, checked at the generator
 * rather than taken from the column type.
 */
export const PUBLIC_BY_DESIGN = new Set([
  // --- shop: a storefront is a shop window; the point is that anyone can look
  "GET /shop",
  "GET /shop/cart",
  "GET /shop/:slug",
  "GET /shop/embed.js",
  // The catalogue as a map. Published products only — the same filter the
  // listing page uses — and it serves nothing the storefront does not already
  // show to anybody who asks.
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
  // The shop's own logo, drawn beside its name on a storefront that may be on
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
  // The preflight a browser sends before it will post JSON from another
  // origin. It answers 204 to a site the business allowed and 403 to anybody
  // else, and it reveals nothing either way.
  /*
   * A customer's own account with the shop, from the shop's own website.
   *
   * Reviewed as a set because they only make sense as one. Every route refuses
   * outright — 404 to a website the shop has not listed, and 403 from the
   * preflight to a website on a different domain from the instance, where a
   * browser would not carry the session anyway.
   *
   * A customer is not a user of this software. Separate table, separate cookie,
   * separate session, so nothing a customer holds can be mistaken for a member
   * of staff by any route ever written — and so that a shop with five thousand
   * customers is not a shop paying for five thousand seats.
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
  // --- links: following a short link is the product, so there is nothing to
  // authenticate. `/l/:key` sits under a prefix on this instance's own host so
  // it cannot shadow the application; the bare `/:key` is served only on a
  // domain the business proved it owns, and an unverified host answers nothing.
  "GET /l/:key",
  "POST /l/:key",
  "GET /:key",
  "POST /:key",
  // The bare custom domain, which somebody types having seen it on a van.
  // Same rule again: only a verified host whose owner set an address gets
  // an answer, and every other `/` — this instance's own front page first —
  // is handed straight back.
  "GET /",
  "OPTIONS /api/embed/newsletter/:key",
  "GET /api/embed/newsletter/:key",
  "POST /api/embed/newsletter/:key",
  // The script that renders those forms on a third-party page. Static, carries
  // no data, and reads nothing about who asked for it.
  "GET /newsletter/embed.js",
  // Tracking. The redirect target is signed and the signature checked before
  // anyone is sent anywhere — without that this was an open redirect.
  "GET /newsletter/click/:id",
  "GET /newsletter/view/:id{.+\\.gif}",
  // The provider reporting a bounce — a robot at the mail provider, so there
  // is no session to have. Authenticated by an HMAC-SHA256 over the payload's
  // timestamp and token under a signing key the business pasted from the
  // provider (stored sealed), with a five-minute replay window and a rate
  // limit in front. Unsigned, mis-signed, stale, or aimed at an instance with
  // no key configured, it answers the same 404 an unknown path does.
  "POST /newsletter/bounces/webhook",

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
   * --- subscriptions: the portal link that puts a card on file
   *
   * The customer's side of automatic collection. The portal token in the
   * address is the whole credential — the platform's own 24-byte minting,
   * matched in constant time, scoped to one contact of one business — the
   * identical footing as the portal page and pay link these sit beside.
   * The first sends the customer to the processor's hosted save-a-card
   * page; the second receives them back and believes nothing in the query
   * string: the session is fetched from the processor over an authenticated
   * call and must carry this contact's own id from when it was created.
   * Deliberately not entitlement-gated: a "save my card" link in a
   * customer's inbox must not 404 because the business's licence lapsed —
   * the charging sweep is the paid feature, and it checks per run.
   */
  "GET /portal/:token/autopay",
  "GET /portal/:token/autopay/done",

  /**
   * --- subscriptions: a subscriber's own pause, resume and cancel
   *
   * The same portal token as the card link above, and the same reasoning:
   * no signup fits every business this module sells to, and the token
   * already reaches every subscriber's inbox on the mail this module
   * already sends. See the doc comment on `subscriber-portal.ts` for why
   * this is trusted alone rather than following the Newsletter's export and
   * erase behind a second, mailed confirmation — nothing here is destroyed,
   * and cancelling is reversible until the period it takes effect at.
   * Deliberately not entitlement-gated either, for the same reason as the
   * card link: a subscriber's only way to stop being billed must not depend
   * on the business's licence.
   */
  "GET /portal/:token/subscriptions",
  "POST /portal/:token/subscriptions/:id",

  /**
   * --- pos: the screen a customer reads over the counter
   *
   * A second screen on a counter is a device and not a user: there is nobody to
   * sign a tablet in, so the address is the whole credential — the platform's
   * own 24-byte minting, unique, revoked by a manager in one press and replaced
   * rather than reused whenever one is asked for again.
   *
   * What it can do is the narrow part. It reads one till's *current* bill and
   * nothing else: no history, no other terminal, no staff name, nothing about
   * the day's takings, and nothing at all once the bill is paid for beyond a
   * total and a thank-you that clears itself after a minute and a half. It
   * writes nothing — a customer tapping a tip needs a card reader's own screen,
   * which has one.
   *
   * Capped at thirty a minute per caller, which is a poll every two seconds with
   * room to spare, and a wrong address is answered exactly as a right one with a
   * quiet till so guessing tells nobody whether they found something.
   */
  "GET /api/pos/display/:token",
  "GET /pos/display/:token",

  /**
   * --- pos: the printer that collects its own work
   *
   * Three methods on one address, because that is the protocol's shape: the
   * printer POSTs its status, GETs the job and DELETEs a confirmation, all at the
   * single URL somebody typed into its setup page.
   *
   * **Why it is public at all.** A printer is a box in a fixed place with nobody
   * to sign it in — the same situation as the counter display, and the same
   * answer: the address is the credential, 24 bytes of the platform's own
   * minting, unique in the table, revoked by deleting the printer. There is no
   * session to read a permission from and no organization on the request to check
   * an entitlement against; the token resolves to exactly one printer row in
   * exactly one organization, or to nothing.
   *
   * **What it can do** is narrow and worth stating, because a public write is
   * unusual here. The POST records that a printer is alive and what it says about
   * itself. The GET hands over one queued document — a receipt or a kitchen chit
   * for *that printer's* organization, which is paper that organization asked for
   * and already prints. The DELETE marks that job done or failed. Nothing reaches
   * any other printer, no sale can be created, cancelled or altered, no figure
   * moves, and nothing in the queue is a document a stranger could have caused to
   * exist.
   *
   * **What a wrong address gets** is what an idle printer gets: `jobReady: false`
   * on the poll, 404 on the fetch, 200 and no body on the confirmation. Guessing
   * tells nobody whether they found anything, and 200 on the confirmation is the
   * protocol's requirement rather than a leak — a device that is refused there
   * only retries.
   *
   * Two rate limits, the same arrangement the display has: a coarse one per
   * caller before the lookup, so guesses cost the guesser rather than our
   * database, and 240 a minute per printer after it, which is a poll every two
   * seconds with room for a device whose interval setting is wrong.
   */
  "POST /api/pos/cloudprnt/:token",
  "GET /api/pos/cloudprnt/:token",
  "DELETE /api/pos/cloudprnt/:token",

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
