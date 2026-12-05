/**
 * Turning a campaign into the message one person receives.
 *
 * The reference executes a full template language with a large function library, and
 * its own documentation warns that this is Turing-complete and that anybody
 * given permission to edit a template can program the host. We do not do that.
 *
 * What a business actually wants from a template is its name in the greeting,
 * an unsubscribe link that works, and its own header and footer. So this
 * substitutes a fixed, named set of placeholders and escapes every value on
 * the way in. Anything it does not recognise is left alone rather than
 * evaluated — a body with `{{ something }}` in it goes out saying
 * `{{ something }}`, which is a typo somebody can see, rather than an error or
 * a program.
 */

export interface Recipient {
  email: string;
  name: string | null;
  token: string;
  attribs: Record<string, unknown>;
}

export interface RenderContext {
  recipient: Recipient;
  campaignName: string;
  subject: string;
  businessName: string;
  /** Where this instance lives, for the links that have to be absolute. */
  baseUrl: string;
  /** Null when the campaign is not on the public archive. */
  archiveUrl: string | null;
  /**
   * The postal address CAN-SPAM requires on every commercial email in the US
   * market, and null where a business has not set one yet.
   */
  businessAddress: string | null;
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

/** "Marta Villalobos" → "Marta". Every greeting anybody writes needs it. */
export function firstName(name: string | null): string {
  return (name ?? "").trim().split(/\s+/)[0] ?? "";
}

/**
 * The placeholders a body may use, and what each becomes.
 *
 * Written down here so the screen can list them. A placeholder somebody cannot
 * discover is a placeholder nobody uses.
 */
export function placeholders(ctx: RenderContext): Record<string, string> {
  const unsubscribe = `${ctx.baseUrl}/newsletter/unsubscribe/${ctx.recipient.token}`;
  return {
    email: ctx.recipient.email,
    name: ctx.recipient.name ?? "",
    first_name: firstName(ctx.recipient.name),
    business: ctx.businessName,
    subject: ctx.subject,
    campaign: ctx.campaignName,
    unsubscribe_url: unsubscribe,
    preferences_url: `${unsubscribe}?manage=1`,
    // Where "see what is held about me" and "delete me" both live — see
    // `privacy.ts`. Beside the unsubscribe link, on the same token, so a
    // reader never needs an account to reach either.
    privacy_url: `${ctx.baseUrl}/newsletter/privacy/${ctx.recipient.token}`,
    archive_url: ctx.archiveUrl ?? "",
    business_address: ctx.businessAddress ?? "",
  };
}

/**
 * Substitutes `{{ name }}` and `{{ attribs.city }}`, and nothing else.
 *
 * Values are escaped, because they end up in HTML and a subscriber's own name
 * is not something this business wrote. An unknown placeholder survives
 * untouched: silently deleting it makes a body that reads wrongly and looks
 * fine, which is worse than one that visibly has a typo in it.
 */
export function fill(
  body: string,
  ctx: RenderContext,
  opts: { escape?: boolean } = {},
): string {
  const known = placeholders(ctx);
  const out = opts.escape === false ? (v: string) => v : escapeHtml;
  return body.replace(
    /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g,
    (whole, key: string) => {
      if (Object.hasOwn(known, key)) return out(known[key] ?? "");
      if (key.startsWith("attribs.")) {
        const found = ctx.recipient.attribs[key.slice("attribs.".length)];
        // An attribute nobody set is nothing, not the word "undefined".
        return found === undefined || found === null ? "" : out(String(found));
      }
      return whole;
    },
  );
}

/**
 * A subject line, filled.
 *
 * Not escaped: a subject is a header, not HTML, so escaping it put
 * "Barker &amp; Pawski" and "O&#39;Brien" in front of the reader. A line
 * break is folded to a space because a subscriber's own attribute must never
 * be able to start a second header.
 */
export function fillSubject(subject: string, ctx: RenderContext): string {
  return fill(subject, ctx, { escape: false }).replace(/[\r\n]+/g, " ");
}

/**
 * Rewrites every link so a click can be counted, and adds the pixel.
 *
 * Only when the business asked for it. Both are off by a setting rather than
 * by a comment somewhere, because both carry obligations in the markets this
 * is sold into, and a product that tracks by default and mentions it in a
 * changelog is a product that got somebody fined.
 *
 * `mailto:` and anchors are left alone: a tracking redirect on a mail link
 * breaks the mail link, and on an anchor it goes nowhere.
 */
/**
 * A signature over the URL a tracking link will redirect to.
 *
 * Without one, `/newsletter/click/<anything>?u=https://evil.example` redirects
 * from the business's own domain to wherever the caller likes. The scheme
 * check that was already here stops `javascript:` — it does not stop that,
 * because a phishing link's whole value is the reputable domain in front of
 * it, and a newsletter's tracker hands one over.
 *
 * Signed rather than checked against the campaign body: a campaign edited
 * after it was sent would otherwise break every link in the mail already
 * sitting in people's inboxes, and the body is the thing most likely to be
 * edited.
 *
 * Truncated to 16 hex characters. 64 bits is far beyond forging for something
 * whose prize is one redirect, and a long query string in a mail client is its
 * own kind of suspicious.
 *
 * `Bun.CryptoHasher` so this stays synchronous — `track` is called per
 * recipient inside the send loop, and making it async to reach
 * `crypto.subtle` would ripple through the whole sender for no gain.
 */
export class MissingRedirectSecret extends Error {
  constructor() {
    super(
      "no BETTER_AUTH_SECRET is set, so a tracked link cannot be signed — an unkeyed hash is one anybody can compute, which reopens the open redirect this signature exists to close",
    );
    this.name = "MissingRedirectSecret";
  }
}

export function signRedirect(campaignId: string, url: string): string {
  /*
   * No secret, no signature — and no silent downgrade.
   *
   * This was `?? ""`, and an empty key turns a keyed hash into a plain SHA-256 of
   * the campaign id and the URL: a value anybody can compute, which is exactly the
   * thing the signature exists to stop. The click redirect would then forward to
   * any address somebody appended, from the business's own domain, carrying
   * whatever trust that domain has.
   *
   * Refusing rather than degrading is what the sibling code does — the SDK's
   * `MissingSecretKey` and the audit chain both stop rather than run unkeyed — and
   * an instance with no `BETTER_AUTH_SECRET` cannot sign a session either, so it is
   * not an instance that is working.
   */
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new MissingRedirectSecret();
  return new Bun.CryptoHasher("sha256", secret)
    .update(`${campaignId}\n${url}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * The key on a confirmation link, which the subscriber's own token is not.
 *
 * That token unsubscribes, and it rides in every tracked link of every campaign
 * — so anybody holding a forwarded newsletter held it, and with it the power to
 * confirm that person's pending lists and lift their blocklist. A confirmation
 * needs the one link that went to the inbox, so it carries a keyed hash over the
 * purpose, the token and the lists it names: the token alone mints nothing, and
 * the lists cannot be edited in the address.
 *
 * 32 hex characters, twice the click signature's, because this one is a
 * credential and not a redirect.
 */
export function signConfirm(subscriberToken: string, listIds: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new MissingRedirectSecret();
  return new Bun.CryptoHasher("sha256", secret)
    .update(`newsletter-confirm\n${subscriberToken}\n${listIds}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * A confirmation link's path. No lists means every list still pending, which
 * only a link we minted can now say.
 */
export function confirmPath(subscriberToken: string, listIds: string[] = []) {
  const l = listIds.join(",");
  return `/newsletter/confirm/${encodeURIComponent(subscriberToken)}?l=${encodeURIComponent(l)}&k=${signConfirm(subscriberToken, l)}`;
}

export function track(
  html: string,
  args: {
    baseUrl: string;
    campaignId: string;
    /** Null keeps the count and not the person. */
    subscriberToken: string | null;
    clicks: boolean;
    views: boolean;
  },
): string {
  let out = html;

  if (args.clicks) {
    out = out.replace(
      /href="(https?:\/\/[^"]+)"/g,
      (whole, url: string) =>
        `href="${args.baseUrl}/newsletter/click/${args.campaignId}?u=${encodeURIComponent(
          url,
        )}&k=${signRedirect(args.campaignId, url)}${
          args.subscriberToken ? `&s=${args.subscriberToken}` : ""
        }"`,
    );
  }

  if (args.views) {
    out += `<img src="${args.baseUrl}/newsletter/view/${args.campaignId}.gif${
      args.subscriberToken ? `?s=${args.subscriberToken}` : ""
    }" alt="" width="1" height="1" style="display:none">`;
  }

  return out;
}

/**
 * Where a template says the campaign's own message goes.
 *
 * Exactly one of these in a campaign template, checked when it is saved: none
 * and the message would vanish, several and the same message would arrive
 * three times.
 */
export const CONTENT = "{{ content }}";

/** How many times a template asks for the message. */
export function contentSlots(template: string): number {
  return (template.match(/\{\{\s*content\s*\}\}/g) ?? []).length;
}

/**
 * The page used when a campaign has no template, or has one that cannot hold a
 * message. Plain on purpose: it is a fallback, not a design.
 */
function bareTemplate(): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{ subject }}</title></head>
<body style="margin:0;padding:24px;background:#f6f7f9;
  font:16px/1.6 system-ui,-apple-system,sans-serif;color:#1a1a1a">
<div style="max-width:38rem;margin:0 auto;background:#fff;border-radius:8px;padding:28px">
${CONTENT}
</div></body></html>`;
}

/**
 * The message, put inside the template that was chosen.
 *
 * The template is the whole document and the campaign is what fills the hole
 * in it. A template with no hole would send an empty letter, so one without
 * `{{ content }}` is not used at all — the plain page is, and the message
 * arrives. Losing the message is the one outcome worth guarding against.
 *
 * A footer with an unsubscribe link in it is not optional decoration: mail
 * without one is mail that gets a business's domain blocked, so one is added
 * when the template does not carry it.
 */
export function wrap(args: {
  body: string;
  /** The template's HTML, or null for a campaign that has no template. */
  template: string | null;
  ctx: RenderContext;
}): string {
  const chosen = args.template?.trim() ?? "";
  const template = contentSlots(chosen) === 1 ? chosen : bareTemplate();

  /*
   * The message goes in before placeholders are filled, so a campaign body
   * carrying `{{ first_name }}` is reached by the same single pass. It is the
   * other way round for values from a subscriber's own record: those are
   * filled last and never expanded again, which is what stops somebody's town
   * being read as a template.
   */
  let page = template.replace(/\{\{\s*content\s*\}\}/, () => args.body);

  // The link itself, not the word: a body saying "reply to unsubscribe" is
  // not a way out, and used to cost the letter its only one.
  if (
    !/\{\{\s*(unsubscribe_url|preferences_url)\s*\}\}|\/newsletter\/unsubscribe\//.test(
      page,
    )
  ) {
    const line =
      '<p style="font-size:12px;opacity:.7">You are receiving this because' +
      ' you subscribed. <a href="{{ unsubscribe_url }}">Unsubscribe</a>' +
      ' · <a href="{{ privacy_url }}">Your data</a>.</p>';
    page = page.includes("</body>")
      ? page.replace("</body>", `${line}</body>`)
      : page + line;
  }

  /**
   * A postal address is not optional decoration either.
   *
   * CAN-SPAM requires a valid physical address on every commercial email sent
   * into the US market, and a business types its own into Settings once — not
   * into every template it ever writes. Added here, the same way the
   * unsubscribe line is, so a custom template that forgot it, or was written
   * before the business had an address to give, still carries one; a template
   * that already names `business_address` is left alone rather than getting a
   * second line. Nothing is added where the business has not set an address —
   * that is a gap for them to close, not one this function can invent.
   */
  if (args.ctx.businessAddress && !/business_address/i.test(page)) {
    const line =
      '<p style="font-size:12px;opacity:.7">{{ business_address }}</p>';
    page = page.includes("</body>")
      ? page.replace("</body>", `${line}</body>`)
      : page + line;
  }

  return fill(page, args.ctx);
}

/** The same message as words, for a reader who does not take HTML. */
export function plainTextOf(html: string): string {
  // Until nothing more comes out: taking a tag from inside another can leave
  // the two halves around it standing as a tag of their own.
  // Stylesheets first and to the end, or the tags of one put together that
  // way are stripped and its rules left behind as words.
  let text = html;
  let before: string;
  do {
    before = text;
    text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
  } while (text !== before);
  do {
    before = text;
    text = text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, "");
  } while (text !== before);
  // The ampersand last. Decoded first, `&amp;lt;` (somebody writing about
  // `&lt;`) was decoded a second time and arrived as a bare `<`.
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
