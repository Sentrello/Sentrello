import { clientIp } from "@sentrello/auth";
import { and, asc, db, eq, inArray, isUuid, not, or } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { recordConsent } from "@sentrello/db/consent";
import { type Credit, creditFooter, creditFor } from "@sentrello/db/credit";
import { putAway } from "@sentrello/db/modules";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type {
  MarketingOptOut,
  ModuleContext,
  RouteContext,
} from "@sentrello/module-sdk";
import {
  HONEYPOT_FIELD,
  calendarDay,
  callerKey,
  looksAutomated,
  rateLimit,
  timingSafeEqual,
} from "@sentrello/module-sdk";
import {
  CUSTOMER_THEME_CSS,
  type CustomerTheme,
  customerThemeFor,
  customerThemeSwitch,
  themeAttribute,
} from "@sentrello/module-sdk";
import { untickContact } from "./bounces";
import { maybeCreateContact, publicLists } from "./forms";
import { subscribe, upsertSubscriber } from "./lists";
import { confirmPath, plainTextOf, signConfirm, signRedirect } from "./render";
import {
  campaignClicks,
  campaignViews,
  campaigns,
  lists,
  subscribers,
  subscriptions,
} from "./schema";
import { fromHeader, settingsFor } from "./sending";
import { transactionalMail } from "./smtp";

/**
 * The pages a reader sees, and the ones a mail client fetches.
 *
 * Server-rendered plain HTML with no script, for the same reason the booking
 * page is: this is opened from an email, often on a phone, sometimes through a
 * mail client's own browser. Anything that needs JavaScript to unsubscribe
 * somebody is an unsubscribe link that sometimes does not work — and in three
 * of our four markets that is not a bug, it is a fine.
 */

const esc = (s: string) =>
  s.replace(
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

const STYLE = `${CUSTOMER_THEME_CSS}
:root{color-scheme:light dark}
body{font:16px/1.6 system-ui,-apple-system,sans-serif;max-width:34rem;
  margin:3rem auto;padding:0 1.25rem}
h1{font-size:1.4rem;margin-bottom:.3rem}
.muted{opacity:.7;font-size:.92rem}
label{display:block;margin:.6rem 0}
input[type=email],input[type=text]{font:inherit;width:100%;padding:.55rem .7rem;
  border:1px solid rgba(128,128,128,.4);border-radius:.375rem;
  background:transparent;color:inherit}
button{font:inherit;font-weight:600;padding:.55rem 1.1rem;border:0;
  border-radius:.375rem;background:#2a807b;color:#fff;cursor:pointer}
.tick{display:flex;align-items:center;gap:.5rem}
.tick input{width:auto}
.hp{position:absolute;left:-9999px}
article img{max-width:100%}
.tools{display:flex;justify-content:flex-end;margin:0 0 1rem}
.credit{margin-top:2rem;opacity:.7;font-size:.8125rem}
.credit a{color:inherit}
`;

/**
 * `path` turns the light/dark switch on.
 *
 * Only the pages a customer keeps — their subscriptions — carry it. The
 * confirmation pages are read once and closed, and a control on them would be
 * a control nobody presses.
 */
function page(
  title: string,
  body: string,
  opts: {
    theme?: CustomerTheme;
    path?: string;
    /** The business's credit line, from `creditFor`; none when left out. */
    credit?: Credit | null;
  } = {},
): string {
  const tools = opts.path
    ? `<p class="tools">${customerThemeSwitch(opts.path, opts.theme)}</p>`
    : "";
  return `<!doctype html><html lang="en"${themeAttribute(opts.theme)}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body>${tools}${body}${creditFooter(opts.credit ?? null)}</body></html>`;
}

/**
 * A single transparent pixel.
 *
 * Written out rather than read from disk: it is 43 bytes, and a file on disk
 * is a file that can go missing on somebody's instance.
 */
/**
 * How often one caller may be counted for one campaign.
 *
 * Both tracking routes wrote a row per request and nothing bounded either. The
 * pixel's address is in every message the business sends, so any recipient —
 * and anything that scans their mail — could fetch it in a loop and write rows
 * until the disk filled. That is the loud failure; the quiet one is worse,
 * because the figures a business reads its campaign by are counts of those rows,
 * and a few thousand requests makes an open rate meaningless.
 *
 * The image is always served and the redirect always followed. Only the
 * counting stops, because a limit a reader can feel is a limit in the wrong
 * place: it is their mail, and they did nothing wrong by opening it twice.
 */
const MOST_COUNTED = 20;
const COUNTING_WINDOW = 60 * 60_000;

/**
 * Which lists a confirmation link names, if it names any.
 *
 * Uuids only, deduplicated, and capped — the value arrives in an address and is
 * read straight into a query. An empty answer means the link named nothing,
 * which is every link minted before it started to.
 */
function onlyFrom(c: RouteContext): string[] {
  return [
    ...new Set(
      (c.req.query("l") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => isUuid(id)),
    ),
  ].slice(0, 50);
}

/**
 * Whether this confirmation link carries its key: a keyed hash over the token
 * and the lists exactly as the address names them. See `signConfirm`.
 */
function confirmSigned(c: RouteContext, token: string): boolean {
  const k = c.req.query("k") ?? "";
  if (!k) return false;
  return timingSafeEqual(k, signConfirm(token, c.req.query("l") ?? ""));
}

/** A confirmation link that no longer confirms, and the way to a fresh one. */
const STALE_CONFIRM = (token: string) => `<h1>This link has expired</h1>
<p>Press the button and a fresh one is sent to the address it went to.</p>
<form method="post" action="/newsletter/confirm/${esc(token)}">
  <button type="submit">Send me a fresh link</button>
</form>`;

const PIXEL = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

/** One organization per instance today; the public pages have no session. */
async function soleOrganization(): Promise<string | undefined> {
  const orgs = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .limit(2);
  return orgs.length === 1 ? orgs[0]?.id : undefined;
}

import { schema } from "@sentrello/db";

type Person = typeof subscribers.$inferSelect;

/*
 * Recorded in both directions.
 *
 * The date somebody left is what defends every message sent before it, and
 * it is the first thing asked for when a complaint arrives. Written after the
 * change, because a withdrawal recorded for something that did not happen is
 * worse than one missing.
 */
async function withdraw(
  person: Person,
  listIds: string[],
  evidence: Record<string, unknown>,
) {
  for (const listId of listIds) {
    await recordConsent({
      organizationId: person.organizationId,
      subject: { kind: "subscriber", id: person.id, label: person.email },
      purpose: "marketing.email",
      granted: false,
      source: "form",
      evidence: { list: listId, ...evidence },
    });
  }
}

/**
 * Somebody asking for no more marketing email at all, from whichever link.
 *
 * Every list they are on, the stronger stop where the business offers it, and
 * the CRM's tick as well — the tick is what automated mail reads, and a person
 * who left every list here was still being sent the follow-ups. The CRM's own
 * unsubscribe link comes the other way, through `MARKETING_OPT_OUT`.
 */
export async function stopEverything(
  person: Person,
  evidence: Record<string, unknown>,
): Promise<void> {
  const settings = await settingsFor(person.organizationId);
  const all = await db
    .select({ listId: subscriptions.listId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.subscriberId, person.id),
        not(eq(subscriptions.status, "unsubscribed")),
      ),
    );
  await db
    .update(subscriptions)
    .set({ status: "unsubscribed", updatedAt: new Date() })
    .where(eq(subscriptions.subscriberId, person.id));
  await withdraw(
    person,
    all.map((row) => row.listId),
    evidence,
  );

  /**
   * The stronger stop, where the business has agreed to offer it.
   *
   * Unsubscribing from every *current* list says nothing about a list that
   * does not exist yet — the next one this business creates would still be
   * free to add this address fresh. Blocklisting closes that: it is the same
   * status a bounce or a GDPR erasure sets, and it is what keeps
   * `audienceIds` from ever selecting them again, on any list, present or
   * future. Left alone where the toggle is off; a per-list unsubscribe still
   * fully works either way.
   */
  if (settings.allowBlocklisting && person.status !== "blocklisted") {
    await db
      .update(subscribers)
      .set({ status: "blocklisted" })
      .where(eq(subscribers.id, person.id));
  }

  await untickContact(person, evidence);
}

/**
 * The CRM's unsubscribe link, arriving here: every subscriber this contact is,
 * by the link or by the address, stopped as if they had pressed ours.
 */
export const optOut: MarketingOptOut = async (
  organizationId,
  who,
  evidence,
) => {
  const email = who.email?.trim().toLowerCase();
  const people = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, organizationId),
        email
          ? or(
              eq(subscribers.contactId, who.contactId),
              eq(subscribers.email, email),
            )
          : eq(subscribers.contactId, who.contactId),
      ),
    );
  for (const person of people) await stopEverything(person, evidence);
};

export function registerPublic(
  ctx: ModuleContext,
  businessName: (organizationId: string) => Promise<string>,
) {
  /**
   * The subscribe page, and the form on it.
   *
   * Only public lists are offered. A private list is one a business puts
   * people on itself, and showing it here is how somebody signs themselves up
   * to the staff announcements.
   */
  ctx.app.get("/newsletter/subscribe", async (c: RouteContext) => {
    const orgId = await soleOrganization();
    if (!orgId) return c.notFound();
    // A business that embeds a form per list on its own site can turn this
    // off; there is then no page on our domain listing everything it runs.
    if (!(await settingsFor(orgId)).subscribePageEnabled) return c.notFound();
    // And a module put away under Modules takes no new addresses. Only a
    // deliberate "off": one nobody has set up yet is unchanged, and every
    // link already sent — confirm, unsubscribe, a privacy request — keeps
    // working whatever this says.
    if (await putAway(orgId, "newsletter")) return c.notFound();

    // Public and not archived: the embedded form has always asked both, and
    // this page asked only the first, so an archived list went on taking
    // signups here.
    const open = await publicLists(orgId);

    const business = await businessName(orgId);
    if (open.length === 0) {
      return c.html(
        page(
          business,
          `<h1>${esc(business)}</h1><p class="muted">There is nothing to subscribe to at the moment.</p>`,
          { credit: await creditFor(orgId, true) },
        ),
      );
    }

    const boxes = open
      .map(
        (list) => `<label class="tick">
  <input type="checkbox" name="lists" value="${esc(list.id)}"${
    open.length === 1 ? " checked" : ""
  }>
  <span><strong>${esc(list.name)}</strong>${
    list.description ? ` — ${esc(list.description)}` : ""
  }</span>
</label>`,
      )
      .join("");

    return c.html(
      page(
        `Subscribe — ${business}`,
        `<h1>Subscribe</h1>
<p class="muted">Leave your address and choose what you would like to hear about.</p>
<form method="post" action="/newsletter/subscribe">
  <label>Email <input type="email" name="email" required autocomplete="email"></label>
  <label>Name <input type="text" name="name" autocomplete="name"></label>
  ${boxes}
  <input class="hp" type="text" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off" aria-hidden="true">
  <p><button type="submit">Subscribe</button></p>
</form>`,
        { credit: await creditFor(orgId, true) },
      ),
    );
  });

  ctx.app.post("/newsletter/subscribe", async (c: RouteContext) => {
    const orgId = await soleOrganization();
    if (!orgId) return c.notFound();
    // The page is off, so nothing may post to it either — otherwise turning it
    // off hides the door and leaves it unlocked.
    if (!(await settingsFor(orgId)).subscribePageEnabled) return c.notFound();
    if (await putAway(orgId, "newsletter")) return c.notFound();

    // A subscribe form on the open internet is a form somebody will point a
    // script at, and every address it invents is one this business then pays
    // to mail.
    const limited = rateLimit(`newsletter:${callerKey(c)}`, 10, 60_000);
    if (!limited.allowed) {
      return c.html(
        page(
          "Slow down",
          "<h1>Slow down a moment</h1><p>Try again shortly.</p>",
        ),
        429,
      );
    }

    const form = await c.req.formData().catch(() => null);
    const body = Object.fromEntries(
      [...(form?.entries() ?? [])].map(([k, v]) => [k, String(v)]),
    );
    if (looksAutomated(body)) {
      // Silent acceptance: telling a bot it was caught teaches it to adapt.
      return c.html(page("Thank you", "<h1>Thank you</h1>"), 202);
    }

    const email = asText(body.email, "email").trim();
    if (!email.includes("@")) {
      return c.html(
        page(
          "That address",
          '<h1>That does not look like an address</h1><p><a href="/newsletter/subscribe">Try again</a></p>',
        ),
        400,
      );
    }

    const chosen = form?.getAll("lists").map(String) ?? [];
    const open = await publicLists(orgId);
    const wanted = open.filter(
      (l) =>
        chosen.includes(l.id) || (chosen.length === 0 && open.length === 1),
    );
    if (wanted.length === 0) {
      return c.html(
        page(
          "Choose one",
          '<h1>Choose at least one</h1><p><a href="/newsletter/subscribe">Go back</a></p>',
        ),
        400,
      );
    }

    /*
     * A refused domain is not a server error, and not an answer either.
     *
     * `upsertSubscriber` throws when an address is off the allow-list or on the
     * blocklist, and nothing here caught it: a visitor whose employer's domain the
     * business had excluded got a 500. Worse, the difference between that and a
     * 200 told anybody probing the form which domains the business had decided
     * about — the policy, readable from outside, one address at a time.
     *
     * So it answers exactly what a successful subscribe answers. The address is
     * not added, nothing is sent, and a prober learns nothing — the same reasoning
     * that makes a new and an existing address give the identical page a few lines
     * below, so that the form never says who is already on the list.
     */
    let person: Awaited<ReturnType<typeof upsertSubscriber>>;
    try {
      person = await upsertSubscriber(
        orgId,
        { email, name: body.name ?? null },
        "stranger",
      );
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return c.html(
        page(
          "Subscribed",
          `<h1>You are subscribed</h1><p class="muted">Every message has a link at the bottom to stop.</p>`,
          { credit: await creditFor(orgId, true) },
        ),
      );
    }

    /*
     * A blocklist is not lifted by somebody typing the address.
     *
     * This did lift it here, reasoning that "standing here asking again" is
     * exactly the request that should undo a self-service stop. The instinct is
     * right and the premise was never checked: nothing on this form proves who is
     * typing, so the strongest stop the product offers — "stop everything", which
     * excludes the address from every list present and future — could be undone by
     * anybody who knew the address, and the consent log would then say the person
     * had asked to come back.
     *
     * So the lift moves to the confirmation, which is the one step that reaches
     * the inbox. Asking again still works; it takes a click.
     */

    const needsConfirming: typeof wanted = [];
    for (const list of wanted) {
      // Asked for by the person, so an old unsubscribe on that list is undone
      // — they are standing here asking again.
      const standing = await subscribe(orgId, person.id, list.id, {
        optin: list.optin,
        byRequest: true,
        source: "form",
        // Kept only where the business switched that on — see `noteConsent`.
        evidence: { ip: clientIp(c), page: "/newsletter/subscribe" },
      });
      /*
       * Whatever the list's setting, if the answer is "unconfirmed" a mail has to
       * go. This used to ask only about double opt-in lists, so somebody coming
       * back to a single opt-in list — unconfirmed until the inbox answers — was
       * left waiting for a message nobody sent. And a blocklisted address is
       * lifted only by the confirmation, so it needs one whatever its standing.
       */
      if (standing === "unconfirmed" || person.status === "blocklisted") {
        needsConfirming.push(list);
      }
    }

    /**
     * And into the CRM, where a list they joined asks for it.
     *
     * After the subscription is written, never before: the subscriber is what
     * the visitor asked for and the contact is a convenience, so nothing here
     * may fail a signup.
     */
    const contactId = await maybeCreateContact(
      ctx,
      orgId,
      wanted,
      email.toLowerCase(),
      body.name ?? null,
    );
    if (contactId && !person.contactId) {
      await db
        .update(subscribers)
        .set({ contactId })
        .where(eq(subscribers.id, person.id));
    }

    if (needsConfirming.length > 0) {
      const asked = await sendConfirmation(
        orgId,
        person,
        needsConfirming,
        businessName,
      );
      /**
       * And if it could not go, say so.
       *
       * These lists need a confirmation before anybody is on them, so an
       * instance that cannot send mail cannot finish this — and the page used
       * to promise an email anyway, to somebody who then waited for it. They
       * are on the list as unconfirmed either way, which is what makes "we
       * will be in touch" true rather than a way of saying nothing.
       */
      if (!asked) {
        return c.html(
          page(
            "Nearly there",
            `<h1>Nearly there</h1>
<p>We have your address, but we could not send the confirmation email just now —
so nothing is sent to you yet.</p>
<p class="muted">Try again later, or get in touch with ${esc(
              await businessName(orgId),
            )} and they will finish it off.</p>`,
            { credit: await creditFor(orgId, true) },
          ),
        );
      }
      return c.html(
        page(
          "Nearly there",
          `<h1>Nearly there</h1>
<p>An email is on its way to ${esc(email)}. Open it and press the link, and you are on.</p>
<p class="muted">Nothing is sent to you until you do.</p>`,
          { credit: await creditFor(orgId, true) },
        ),
      );
    }

    return c.html(
      page(
        "Subscribed",
        `<h1>You are subscribed</h1><p class="muted">Every message has a link at the bottom to stop.</p>`,
        { credit: await creditFor(orgId, true) },
      ),
    );
  });

  /**
   * The link in a confirmation email shows a button. It does not confirm.
   *
   * This route used to do the confirming itself, on a GET — and a GET in an email
   * is fetched by things that are not the person. Outlook Safe Links, Proofpoint,
   * Barracuda and Gmail's prefetch open every URL in a message, so double opt-in
   * confirmed itself before the human had seen it, and `recordConsent` filed the
   * scanner's address as the proof that somebody held the mailbox. That is the
   * evidence a regulator asks for first, and it was being written about a machine.
   *
   * So the GET draws a page with one button and writes nothing; the POST behind it
   * confirms. A scanner follows links, not forms.
   *
   * It stays a plain server-rendered form with no script, because an unsubscribe and
   * a confirmation both have to work in a mail client's browser with everything
   * turned off.
   */
  ctx.app.get("/newsletter/confirm/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.token, token))
      .limit(1);
    if (!person) return c.notFound();

    const business = await businessName(person.organizationId);
    const credit = await creditFor(person.organizationId, true);
    if (!confirmSigned(c, token)) {
      return c.html(
        page(`Confirm — ${business}`, STALE_CONFIRM(token), { credit }),
      );
    }
    return c.html(
      page(
        `Confirm — ${business}`,
        `<h1>One more tap</h1>
         <p>Press the button and you are on the list.</p>
         <form method="post" action="/newsletter/confirm/${esc(token)}?${esc(
           new URLSearchParams({
             l: c.req.query("l") ?? "",
             k: c.req.query("k") ?? "",
           }).toString(),
         )}">
           <button type="submit">Confirm</button>
         </form>`,
        { credit },
      ),
    );
  });

  /** And the button, which is where the confirming happens. */
  ctx.app.post("/newsletter/confirm/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.token, token))
      .limit(1);
    if (!person) return c.notFound();

    /*
     * Only the link that went to the inbox confirms.
     *
     * The token in the address is the subscriber's own, and it also unsubscribes
     * and rides in every tracked link of every campaign — so a forwarded
     * newsletter used to be enough to confirm somebody's pending lists and lift
     * their blocklist. A link without the confirmation key (or one minted before
     * it existed) confirms nothing; it can ask for a fresh link to be mailed to
     * the address on file, which proves the inbox again.
     */
    if (!confirmSigned(c, token)) {
      const credit = await creditFor(person.organizationId, true);
      const business = await businessName(person.organizationId);
      const limited = rateLimit(
        `newsletter:reconfirm:${person.id}`,
        3,
        60 * 60_000,
      );
      if (!limited.allowed || person.status === "blocklisted") {
        // A blocklisted address is only ever mailed from its own fresh request
        // through a form, never from a link somebody else may be holding.
        return c.html(
          page(`Confirm — ${business}`, STALE_CONFIRM(token), { credit }),
        );
      }
      const waiting = await db
        .select({ id: lists.id, name: lists.name })
        .from(subscriptions)
        .innerJoin(lists, eq(lists.id, subscriptions.listId))
        .where(
          and(
            eq(subscriptions.subscriberId, person.id),
            eq(subscriptions.status, "unconfirmed"),
            ...(onlyFrom(c).length > 0
              ? [inArray(subscriptions.listId, onlyFrom(c))]
              : []),
          ),
        );
      if (waiting.length > 0) {
        await sendConfirmation(
          person.organizationId,
          person,
          waiting,
          businessName,
        );
      }
      return c.html(
        page(
          `Check your email — ${business}`,
          `<h1>Check your email</h1>
<p>If anything is still waiting for your answer, a fresh link is on its way to the address it was sent to.</p>`,
          { credit },
        ),
      );
    }

    /*
     * The lists the message was about, when it said.
     *
     * The token is per-subscriber and the link used to carry nothing else, so
     * pressing the button confirmed *every* list the person had pending —
     * including one they were added to a month after the mail went out, by an
     * import or by somebody at the business. The link names them now, and the
     * names only ever narrow: a row still has to exist and still has to be
     * pending, so an id typed into the address confirms nothing that was not
     * already waiting for this person's answer.
     *
     * A signed link naming none confirms everything pending; only this
     * module can mint one.
     */
    const only = onlyFrom(c);
    const pending = and(
      eq(subscriptions.subscriberId, person.id),
      eq(subscriptions.status, "unconfirmed"),
      ...(only.length > 0 ? [inArray(subscriptions.listId, only)] : []),
    );

    // What this press confirmed, from the write itself. A read first and an
    // update after let two presses together both see the same waiting lists,
    // and the consent history recorded the person agreeing twice to each.
    const confirming = await db
      .update(subscriptions)
      .set({ status: "confirmed", updatedAt: new Date() })
      .where(pending)
      .returning({ listId: subscriptions.listId });

    /*
     * The best evidence this module can produce.
     *
     * A double opt-in confirmation is somebody proving they hold the address and
     * asking again, and it is the thing a regulator asks to see first.
     *
     * It confirms every list this subscriber has pending rather than the ones the
     * message named, because the token is per-subscriber and the link carries no
     * list. That is a real looseness — a list added later is confirmed by an older
     * link — and it is now somebody pressing a button rather than a mail gateway
     * opening a URL, which was the part that mattered.
     */
    for (const row of confirming) {
      await recordConsent({
        organizationId: person.organizationId,
        subject: { kind: "subscriber", id: person.id, label: person.email },
        purpose: "marketing.email",
        granted: true,
        source: "form",
        evidence: {
          confirmed: true,
          list: row.listId,
          ip: clientIp(c),
        },
      });
    }

    /*
     * And a self-service blocklist is lifted here, where the inbox has answered.
     *
     * "Stop everything" sets the subscriber to `blocklisted`, which keeps them off
     * every list present and future. Coming back from that is a real thing somebody
     * does, and the subscribe form used to do it on the strength of a typed address
     * — which is no evidence at all. A button pressed from a link sent to the
     * address is, so this is where it belongs.
     */
    if (person.status === "blocklisted") {
      await db
        .update(subscribers)
        .set({ status: "enabled" })
        .where(eq(subscribers.id, person.id));
    }

    const business = await businessName(person.organizationId);
    return c.html(
      page(
        `Confirmed — ${business}`,
        "<h1>Confirmed</h1><p>You are on the list. Every message has a link at the bottom to stop.</p>",
        { credit: await creditFor(person.organizationId, true) },
      ),
    );
  });

  /**
   * Unsubscribing, and choosing which list to leave.
   *
   * One press stops everything, because that is what somebody pressing the
   * link in an email means. The list of lists is offered as well, for the
   * person who wants the shop closures and not the offers.
   */
  ctx.app.get("/newsletter/unsubscribe/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.token, token))
      .limit(1);
    if (!person) return c.notFound();

    const business = await businessName(person.organizationId);
    const settings = await settingsFor(person.organizationId);
    const { theme, setCookie } = customerThemeFor({
      query: (name) => c.req.query(name),
      header: (name) => c.req.header(name),
    });
    if (setCookie) c.header("set-cookie", setCookie, { append: true });
    const mine = await db
      .select({
        listId: subscriptions.listId,
        status: subscriptions.status,
        name: lists.name,
      })
      .from(subscriptions)
      .innerJoin(lists, eq(lists.id, subscriptions.listId))
      .where(eq(subscriptions.subscriberId, person.id));

    const boxes = mine
      .map(
        (m) => `<label class="tick">
  <input type="checkbox" name="lists" value="${esc(m.listId)}"${
    m.status === "unsubscribed" ? "" : " checked"
  }>
  <span>${esc(m.name)}</span>
</label>`,
      )
      .join("");

    /**
     * Two switches this page answers to, neither of which may remove the
     * one thing that has to stay: some way to leave everything, in one step,
     * on this page, with no account.
     *
     * `allowPreferences` off drops the per-list form — a business that does
     * not want somebody quietly staying on the closures list while leaving
     * the offers has said so. `allowBlocklisting` off is answered below, in
     * the handler: it decides whether "stop everything" also puts the
     * address beyond reach of a list that does not exist yet, not whether
     * the button exists — that part is not optional.
     */
    const manage = settings.allowPreferences
      ? `<form method="post" action="/newsletter/unsubscribe/${esc(token)}">
  ${boxes}
  <p><button type="submit" name="action" value="save">Save these</button></p>
</form>`
      : "";

    return c.html(
      page(
        `Your subscriptions — ${business}`,
        `<h1>Your subscriptions</h1>
<p class="muted">${esc(person.email)}</p>
${manage}
<form method="post" action="/newsletter/unsubscribe/${esc(token)}">
  <p><button type="submit" name="action" value="all">Stop everything</button></p>
</form>`,
        {
          theme,
          path: `/newsletter/unsubscribe/${esc(token)}`,
          credit: await creditFor(person.organizationId, true),
        },
      ),
    );
  });

  ctx.app.post("/newsletter/unsubscribe/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const [person] = await db
      .select()
      .from(subscribers)
      .where(eq(subscribers.token, token))
      .limit(1);
    if (!person) return c.notFound();

    const settings = await settingsFor(person.organizationId);
    const form = await c.req.formData().catch(() => null);
    const requested = asTextOrNothing(form?.get("action"), "action") ?? "all";
    // A "save" only means something when the granular form was offered; a
    // business that switched it off is trusted server-side too, not only by
    // hiding the button — a cached copy of the page must not still work.
    const action =
      requested === "save" && !settings.allowPreferences ? "all" : requested;
    const keep = (form?.getAll("lists") ?? []).map(String);

    if (action === "all" || keep.length === 0) {
      await stopEverything(person, { page: "/newsletter/unsubscribe" });
    } else {
      const mine = await db
        .select({ id: subscriptions.id, listId: subscriptions.listId })
        .from(subscriptions)
        .where(eq(subscriptions.subscriberId, person.id));
      const dropping = mine
        .filter((m) => !keep.includes(m.listId))
        .map((m) => m.id);
      if (dropping.length > 0) {
        await db
          .update(subscriptions)
          .set({ status: "unsubscribed", updatedAt: new Date() })
          .where(inArray(subscriptions.id, dropping));
        await withdraw(
          person,
          mine.filter((m) => dropping.includes(m.id)).map((m) => m.listId),
          { page: "/newsletter/unsubscribe" },
        );
      }
    }

    const business = await businessName(person.organizationId);
    /*
     * The question comes after, never before.
     *
     * "Why are you leaving?" on the way out is a dark pattern and, worse,
     * something that can fail between somebody pressing the button and being
     * unsubscribed. They are already gone by the time this is drawn; this is
     * optional, one box, and skipping it costs nothing.
     */
    return c.html(
      page(
        `Done — ${business}`,
        `<h1>Done</h1><p>Nothing further will be sent${
          action === "all" ? "" : " from the lists you unticked"
        }.</p>
<form method="post" action="/newsletter/unsubscribe/${esc(token)}/reason">
  <p><label for="reason">If you would like to say why, it helps.</label></p>
  <p><input id="reason" name="reason" type="text" maxlength="300" /></p>
  <p><button type="submit">Send it</button></p>
</form>`,
        { credit: await creditFor(person.organizationId, true) },
      ),
    );
  });

  /**
   * Why they left, when they say.
   *
   * `unsubscribed_reason` has been a column since the module was written and
   * nothing wrote it, so the one thing a business can actually act on after
   * somebody leaves was asked of nobody. Separate from the unsubscribe
   * itself on purpose: that one is legally load-bearing and this one is a
   * courtesy, and a courtesy must not be able to break it.
   */
  ctx.app.post(
    "/newsletter/unsubscribe/:token/reason",
    async (c: RouteContext) => {
      const token = c.req.param("token") ?? "";
      const [person] = await db
        .select({
          id: subscribers.id,
          organizationId: subscribers.organizationId,
        })
        .from(subscribers)
        .where(eq(subscribers.token, token))
        .limit(1);
      if (!person) return c.notFound();

      const form = await c.req.formData().catch(() => null);
      const reason = (asTextOrNothing(form?.get("reason"), "reason") ?? "")
        .trim()
        .slice(0, 300);

      /*
       * Only from somebody who has actually left.
       *
       * The token reaches this whether or not the unsubscribe happened, and
       * a reason recorded against a live subscriber would put "too many of
       * them" in quotation marks beside an active address on the business's
       * own list. Nothing here can unsubscribe anybody, so the check is
       * about what the record means rather than about what it permits.
       */
      const [live] = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.subscriberId, person.id),
            not(eq(subscriptions.status, "unsubscribed")),
          ),
        )
        .limit(1);

      if (reason && !live) {
        await db
          .update(subscribers)
          .set({ unsubscribedReason: reason, updatedAt: new Date() })
          .where(eq(subscribers.id, person.id));
      }

      const business = await businessName(person.organizationId);
      return c.html(
        page(
          `Thank you — ${business}`,
          "<h1>Thank you</h1><p>That is all we needed. Nothing further will be sent.</p>",
          { credit: await creditFor(person.organizationId, true) },
        ),
      );
    },
  );

  /**
   * The pixel, and the redirect.
   *
   * Both answer whatever happens: a tracking pixel that 500s is a broken image
   * in somebody's inbox, and a click that fails to redirect is a customer who
   * did not reach the page they were promised. Counting is the part that is
   * allowed to fail.
   */
  ctx.app.get("/newsletter/view/:id{.+\\.gif}", async (c: RouteContext) => {
    const id = (c.req.param("id") ?? "").replace(/\.gif$/, "");
    try {
      const [campaign] = await db
        .select({
          id: campaigns.id,
          organizationId: campaigns.organizationId,
        })
        .from(campaigns)
        .where(eq(campaigns.id, id))
        .limit(1);
      if (campaign) {
        const settings = await settingsFor(campaign.organizationId);
        if (
          settings.trackViews &&
          rateLimit(
            `newsletter:view:${campaign.id}:${callerKey(c)}`,
            MOST_COUNTED,
            COUNTING_WINDOW,
          ).allowed
        ) {
          const token = c.req.query("s");
          const person = token
            ? (
                await db
                  .select({ id: subscribers.id })
                  .from(subscribers)
                  .where(eq(subscribers.token, token))
                  .limit(1)
              )[0]
            : undefined;
          await db.insert(campaignViews).values({
            organizationId: campaign.organizationId,
            campaignId: campaign.id,
            subscriberId: settings.identifyTracking
              ? (person?.id ?? null)
              : null,
          });
        }
      }
    } catch {
      // Counting is not worth a broken image.
    }

    return c.body(PIXEL, 200, {
      "content-type": "image/gif",
      "cache-control": "no-store, private",
    });
  });

  ctx.app.get("/newsletter/click/:id", async (c: RouteContext) => {
    const id = c.req.param("id") ?? "";
    const url = c.req.query("u") ?? "";
    // Only somewhere a browser can go, and only over the two schemes anybody
    // links to: this stops `javascript:` and `data:`.
    if (!/^https?:\/\//i.test(url)) return c.notFound();

    /**
     * And only somewhere this campaign actually linked to.
     *
     * The scheme check alone left an open redirect: anyone could send
     * `/newsletter/click/<anything>?u=https://evil.example` and have the
     * business's own domain forward to it. A phishing link's whole value is
     * the reputable domain in front of it, and a tracker that redirects
     * anywhere hands one over — to every business running this module.
     *
     * Compared in constant time, because it is a signature.
     */
    const supplied = c.req.query("k") ?? "";
    if (!timingSafeEqual(supplied, signRedirect(id, url))) return c.notFound();

    try {
      const [campaign] = await db
        .select({
          id: campaigns.id,
          organizationId: campaigns.organizationId,
        })
        .from(campaigns)
        .where(eq(campaigns.id, id))
        .limit(1);
      if (campaign) {
        const settings = await settingsFor(campaign.organizationId);
        if (
          settings.trackClicks &&
          rateLimit(
            `newsletter:click:${campaign.id}:${callerKey(c)}`,
            MOST_COUNTED,
            COUNTING_WINDOW,
          ).allowed
        ) {
          const token = c.req.query("s");
          const person = token
            ? (
                await db
                  .select({ id: subscribers.id })
                  .from(subscribers)
                  .where(eq(subscribers.token, token))
                  .limit(1)
              )[0]
            : undefined;
          await db.insert(campaignClicks).values({
            organizationId: campaign.organizationId,
            campaignId: campaign.id,
            subscriberId: settings.identifyTracking
              ? (person?.id ?? null)
              : null,
            url,
          });
        }
      }
    } catch {
      // The customer still goes where they were promised.
    }

    return c.redirect(url, 302);
  });

  /**
   * The archive: what has been sent, readable without an inbox.
   *
   * Off unless a business turns it on, and per campaign as well — a price list
   * for one customer is not something to publish because a setting was left at
   * its default.
   */
  ctx.app.get("/newsletter/archive", async (c: RouteContext) => {
    const orgId = await soleOrganization();
    if (!orgId) return c.notFound();
    const settings = await settingsFor(orgId);
    if (!settings.archiveEnabled) return c.notFound();

    const sent = await db
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.organizationId, orgId),
          eq(campaigns.status, "finished"),
          eq(campaigns.archive, true),
        ),
      )
      .orderBy(asc(campaigns.finishedAt));

    const business = await businessName(orgId);
    /*
     * Sent when, where the business is.
     *
     * A letter finished at seven on a Tuesday evening in Denver is stored at
     * one in the morning on Wednesday. Printed in the server's own zone, the
     * archive dates a letter to a day nobody involved remembers — and the
     * date moves if the business ever moves its hosting.
     */
    const zone = (await timezoneFor(orgId)) ?? "UTC";
    const sentOn = (at: Date | null) =>
      at ? calendarDay(at, "en-US", { dateStyle: "long", timeZone: zone }) : "";
    const items = sent
      .reverse()
      .map(
        (campaign) => `<li><a href="/newsletter/archive/${esc(
          campaign.archiveSlug ?? "",
        )}">${esc(campaign.subject)}</a>
<div class="muted">${sentOn(campaign.finishedAt)}</div></li>`,
      )
      .join("");

    return c.html(
      page(
        `Newsletter — ${business}`,
        `<h1>${esc(business)}</h1>
${items ? `<ul>${items}</ul>` : '<p class="muted">Nothing published yet.</p>'}
<p class="muted"><a href="/newsletter/subscribe">Subscribe</a></p>`,
        { credit: await creditFor(orgId, true) },
      ),
    );
  });

  ctx.app.get("/newsletter/archive/:slug", async (c: RouteContext) => {
    const slug = c.req.param("slug") ?? "";
    const [campaign] = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.archiveSlug, slug), eq(campaigns.archive, true)))
      .limit(1);
    if (!campaign || campaign.status !== "finished") return c.notFound();

    const settings = await settingsFor(campaign.organizationId);
    if (!settings.archiveEnabled) return c.notFound();

    const business = await businessName(campaign.organizationId);
    /**
     * The body as it was written, with nobody's name in it.
     *
     * A campaign body is HTML the business wrote, so it is rendered — but the
     * placeholders belong to a recipient and there is no recipient here. They
     * are stripped rather than left showing `{{ first_name }}` to a stranger.
     */
    const body = campaign.bodyHtml.replace(/\{\{\s*[a-zA-Z0-9_.]+\s*\}\}/g, "");

    /*
     * The one page on this instance that renders HTML somebody typed.
     *
     * A campaign body is HTML the business wrote, and rendering it is the whole
     * point of an archive — but "the business wrote it" is one staff member with
     * `newsletter:update` and nothing else, served from the application's own
     * origin to whoever opens the page, including an admin with a session. A
     * `<script>` in a campaign body ran there with nothing stopping it.
     *
     * So: no script, no plugins, nothing fetched from anywhere but here, and
     * images and styles only, which is all an email body legitimately needs.
     * Frames are refused outright rather than listed, because an archive page is
     * not an embed. The documents module serves uploaded files under the same
     * reasoning, and the booking pages set a policy for the framing question.
     */
    c.header(
      "content-security-policy",
      [
        "default-src 'none'",
        "img-src 'self' data: https:",
        "style-src 'self' 'unsafe-inline'",
        "frame-ancestors 'none'",
        "form-action 'self'",
      ].join("; "),
    );
    c.header("x-content-type-options", "nosniff");

    return c.html(
      page(
        `${campaign.subject} — ${business}`,
        `<h1>${esc(campaign.subject)}</h1>
<p class="muted">${
          campaign.finishedAt
            ? calendarDay(campaign.finishedAt, "en-US", {
                dateStyle: "long",
                // The same zone the list of them uses, for the same reason.
                timeZone: (await timezoneFor(campaign.organizationId)) ?? "UTC",
              })
            : ""
        }</p>
<article>${body}</article>
<p class="muted"><a href="/newsletter/archive">More from ${esc(business)}</a> · <a href="/newsletter/subscribe">Subscribe</a></p>`,
        { credit: await creditFor(campaign.organizationId, true) },
      ),
    );
  });
}

/**
 * The "press this to confirm" email.
 *
 * Sent once, when somebody joins a double opt-in list. It is the only thing
 * that reaches an unconfirmed address, and it says which lists it is about so
 * a person who has forgotten subscribing knows what they are agreeing to.
 */
async function sendConfirmation(
  organizationId: string,
  person: typeof subscribers.$inferSelect,
  /**
   * The lists being confirmed.
   *
   * The name is what the reader sees; the id is what the link carries, so
   * pressing the button a month later confirms what the message was about and
   * not a list somebody has been added to since. The ids only ever narrow —
   * a subscription has to exist and be pending for either to touch it.
   */
  wanted: { id: string; name: string }[],
  businessName: (organizationId: string) => Promise<string>,
): Promise<boolean> {
  /*
   * A relative link means nothing in an inbox, and the request's own origin,
   * which stood in for an unset address, is whatever Host the caller sent:
   * a confirmation could go out from us pointing at somebody else's site.
   * With no address configured nothing is sent, and the caller says so.
   */
  const base = configuredBaseUrl();
  if (!base) return false;
  const mail = await transactionalMail(
    organizationId,
    (await settingsFor(organizationId)).fromEmail ?? null,
  );
  if (!mail) return false;

  const business = await businessName(organizationId);
  const settings = await settingsFor(organizationId);
  const named = wanted.map((l) => `<li>${esc(l.name)}</li>`).join("");
  let link: string;
  try {
    link = confirmPath(
      person.token,
      wanted.map((l) => l.id),
    );
  } catch (err) {
    // No key to sign with: the same "could not send" a mail outage gives.
    console.warn(
      `[newsletter] could not sign a confirmation link: ${(err as Error).message}`,
    );
    return false;
  }

  const html = `<!doctype html><html><body style="font:16px/1.6 system-ui,sans-serif">
<p>Somebody — we hope you — asked to hear from ${esc(business)}.</p>
<ul>${named}</ul>
<p><a href="${base}${esc(link)}"
  style="display:inline-block;padding:.6rem 1.1rem;background:#2a807b;color:#fff;
  border-radius:.375rem;text-decoration:none">Yes, subscribe me</a></p>
<p style="opacity:.7;font-size:.9rem">If it was not you, ignore this and nothing
further will be sent.${
    settings.businessAddress ? `<br>${esc(settings.businessAddress)}` : ""
  }</p>
</body></html>`;

  /**
   * A signup must not fail because the mail did not go.
   *
   * By the time this runs the subscriber row is already written and the person
   * is on the list waiting to confirm. Throwing here turns a successful signup
   * into a 500 on somebody's website, and they submit the form again — which
   * is how one person becomes three unconfirmed rows and still never gets the
   * email. Logged and swallowed instead; a resend is a button somebody can
   * press, an outage is not.
   */
  try {
    await mail.send({
      to: person.email,
      subject: `Confirm your subscription to ${business}`,
      html,
      from: fromHeader(settings.fromName, settings.fromEmail),
    });
    return true;
  } catch (err) {
    console.warn(
      `[newsletter] could not send the confirmation to ${person.email}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/** Exported for the archive page's own test. */
export { plainTextOf };

/**
 * Shared with the signup forms, which need exactly the same email.
 *
 * A second confirmation mail that said something slightly different would be a
 * second thing to keep correct, and the one people actually receive would
 * depend on which door they came through.
 */
export { sendConfirmation, esc, page };
