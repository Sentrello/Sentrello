import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, schema, sql } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { contactHasEmail } from "@sentrello/db/crm";
import { putAway } from "@sentrello/db/modules";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  HONEYPOT_FIELD,
  callerKey,
  corsHeaders,
  looksAutomated,
  normalizeOrigin,
  originAllowed,
  rateLimit,
} from "@sentrello/module-sdk";
import { embedScript } from "./embed";
import type { ModuleOnly } from "./helpers";
import { subscribe, upsertSubscriber } from "./lists";
import { lists, subscribers } from "./schema";

/**
 * The subscription form a business puts on its own website.
 *
 * Not a form builder. The reference generates HTML: you tick the public lists
 * a signup should join and copy the markup, which posts to the public
 * subscribe endpoint this module already serves. There is no form to store, no
 * submissions table, and nothing to keep in step — the lists are the state,
 * and the HTML is a view of them.
 *
 * That is a better design than the builder that was here first, for a reason
 * worth writing down: a stored form is a second place a list's name and opt-in
 * mode live, and the two drift. Generated markup cannot drift from what
 * generated it.
 *
 * Where a signup should also become a CRM contact, that is a property of the
 * list rather than of the form — see `lists.createContact`. The form is markup;
 * it has nowhere to keep a setting, and "should people on this list be in the
 * book" is a question about the list anyway.
 */

/** Only public, unarchived lists can be offered on somebody's website. */
export async function publicLists(organizationId: string) {
  return db
    .select()
    .from(lists)
    .where(
      and(
        eq(lists.organizationId, organizationId),
        eq(lists.visibility, "public"),
        eq(lists.archived, false),
      ),
    )
    .orderBy(lists.name);
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c] ?? c,
  );

/**
 * The markup somebody pastes into their own page.
 *
 * Plain HTML with no script and no styling: it lands in somebody else's site,
 * which has its own stylesheet and its own opinions, and markup that arrives
 * with a design is markup that fights the page it is on.
 *
 * The lists travel as hidden inputs carrying their ids, which is what the
 * public subscribe endpoint already reads. A form with none of them subscribes
 * nobody, so the caller is expected to have ticked at least one.
 */
export function formHtml(
  baseUrl: string,
  chosen: { id: string; name: string }[],
  opts: { askName?: boolean } = {},
): string {
  const action = `${baseUrl.replace(/\/$/, "")}/newsletter/subscribe`;
  const hidden = chosen
    .map(
      (l) =>
        `  <input type="hidden" name="lists" value="${esc(l.id)}" /><!-- ${esc(l.name)} -->`,
    )
    .join("\n");

  return `<form method="post" action="${esc(action)}">
  <label>Email
    <input type="email" name="email" required />
  </label>
${
  opts.askName === false
    ? ""
    : `  <label>Name
    <input type="text" name="name" />
  </label>
`
}${hidden}
  <button type="submit">Subscribe</button>
</form>`;
}

export function registerNewsletterForms(
  ctx: ModuleContext,
  businessName: (organizationId: string) => Promise<string>,
  moduleOnly: ModuleOnly,
) {
  /**
   * The script a website loads. Static, cached, and carrying nothing about
   * who asked for it.
   */
  ctx.app.get("/newsletter/embed.js", (c: RouteContext) => {
    c.header("content-type", "application/javascript; charset=utf-8");
    c.header("cache-control", "public, max-age=3600");
    return c.body(embedScript());
  });

  /**
   * What the script needs to draw one list's form.
   *
   * No session: the visitor filling it in is a member of nothing and must
   * never be asked to sign in, which is the whole reason the form is worth
   * having. Only public, unarchived lists answer, and only from a site the
   * business allowed.
   */
  /**
   * The preflight, without which no browser ever sends the POST below.
   *
   * A cross-origin POST carrying JSON is not a simple request: the browser asks
   * first, with OPTIONS, and if that is not answered it stops there. This route
   * had no OPTIONS handler at all, so a website could read the list and never
   * subscribe anybody to it — and the failure lands in the browser as a network
   * error, with the server showing nothing, because the request it would have
   * logged was never made.
   *
   * It went unnoticed because the embed script did not trigger a preflight. Its
   * own site posted in a shape that avoided one, so the only caller there was
   * worked, and the endpoint was unusable by everybody else.
   */
  ctx.app.options("/api/embed/newsletter/:key", async (c: RouteContext) => {
    const [list] = await db
      .select()
      .from(lists)
      .where(eq(lists.publicKey, c.req.param("key") ?? ""))
      .limit(1);
    // A preflight is the browser asking about the subscribe that follows,
    // and it always carries an Origin.
    const decision = originAllowed(
      c.req.header("origin"),
      list?.allowedOrigins ?? [],
      "write",
      c.req.url,
    );
    if (!list || list.visibility !== "public" || list.archived) {
      return c.body(null, 403);
    }
    if (!decision.allowed) return c.body(null, 403);
    return c.body(null, 204, corsHeaders(decision.echo));
  });

  ctx.app.get("/api/embed/newsletter/:key", async (c: RouteContext) => {
    const [list] = await db
      .select()
      .from(lists)
      .where(eq(lists.publicKey, c.req.param("key") ?? ""))
      .limit(1);
    if (!list || list.visibility !== "public" || list.archived) {
      return c.notFound();
    }

    /*
     * A read, so a caller with no `Origin` is not an unlisted one.
     *
     * This is what an embedded form fetches to draw itself — its name, its
     * fields, its consent text. A browser sends no `Origin` on a same-origin
     * GET, and a site that renders its pages at build time sends none at all,
     * so once a list named the website it lives on, the form on that website
     * could no longer read its own description. Nothing is protected by
     * refusing those: this answers what the subscribe page shows anybody.
     *
     * The POST below stays strict, and that is the one the allow-list is for.
     */
    const decision = originAllowed(
      c.req.header("origin"),
      list.allowedOrigins,
      "read",
      c.req.url,
    );
    if (!decision.allowed) return c.notFound();

    /*
     * A limit on the read as well as on the subscribe.
     *
     * Looser than subscribing — this is what a page fetches to draw the form,
     * so a visitor reading three pages asks three times, and a limit tight
     * enough to matter would be tight enough to break a newsletter on a busy
     * site. Sixty a minute is a reader; it is not a script.
     */
    const reads = rateLimit(`newsletter-read:${callerKey(c)}`, 60, 60_000);
    if (!reads.allowed) {
      return c.json({ error: "too many" }, 429, corsHeaders(decision.echo));
    }

    // A module put away under Modules takes no new addresses, here either: the
    // embedded form is the same door as the subscribe page, on somebody else's
    // site. A deliberate "off" only.
    if (await putAway(list.organizationId, "newsletter")) return c.notFound();

    return c.json(
      {
        name: list.name,
        /*
         * Asked for whenever the list feeds the CRM, because a contact with
         * only an address is the thin row the CRM screen warns about.
         * Otherwise it is the business's choice, and was hardcoded true —
         * so the setting existed on no screen and the form asked for a name
         * whatever anybody wanted.
         */
        askName: list.createContact || list.askName,
        cta: "Subscribe",
        honeypot: HONEYPOT_FIELD,
      },
      200,
      corsHeaders(decision.echo),
    );
  });

  ctx.app.post("/api/embed/newsletter/:key", async (c: RouteContext) => {
    const [list] = await db
      .select()
      .from(lists)
      .where(eq(lists.publicKey, c.req.param("key") ?? ""))
      .limit(1);
    if (!list || list.visibility !== "public" || list.archived) {
      return c.notFound();
    }

    // Subscribing is the write the allow-list exists for: an address, from a
    // key anybody can read off the page the form is on.
    const decision = originAllowed(
      c.req.header("origin"),
      list.allowedOrigins,
      "write",
      c.req.url,
    );
    if (!decision.allowed) return c.notFound();
    // Put away is put away for the write as well as the read: the GET beside
    // this refused, and the post it fronts went on taking addresses.
    if (await putAway(list.organizationId, "newsletter")) return c.notFound();

    // A signup form on the open internet is a form somebody will point a
    // script at, and every address it invents is one this business then pays
    // to mail.
    const limited = rateLimit(`newsletter-embed:${callerKey(c)}`, 10, 60_000);
    if (!limited.allowed) {
      return c.json({ error: "too many" }, 429, corsHeaders(decision.echo));
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      string
    >;
    if (looksAutomated(body)) {
      // Silent acceptance: telling a bot it was caught teaches it to adapt.
      return c.json({ ok: true }, 202, corsHeaders(decision.echo));
    }

    const email = asText(body.email, "email").trim().toLowerCase();
    if (!email.includes("@")) {
      return c.json(
        { error: "that does not look like an address" },
        400,
        corsHeaders(decision.echo),
      );
    }
    const name = asText(body.name, "name").trim() || null;

    const person = await upsertSubscriber(
      list.organizationId,
      { email, name },
      "stranger",
    );
    // Asked for by the person, so an old unsubscribe on that list is undone —
    // they are standing here asking again.
    const standing = await subscribe(list.organizationId, person.id, list.id, {
      optin: list.optin,
      byRequest: true,
    });

    // Whatever the list's setting: a returning address is unconfirmed until
    // the inbox answers, and a blocklisted one is lifted only by that answer.
    const confirming =
      standing === "unconfirmed" || person.status === "blocklisted";
    if (confirming) {
      const { sendConfirmation } = await import("./public");
      await sendConfirmation(list.organizationId, person, [list], businessName);
    }

    const contactId = await maybeCreateContact(
      ctx,
      list.organizationId,
      [list],
      email,
      name,
    );
    if (contactId && !person.contactId) {
      await db
        .update(subscribers)
        .set({ contactId })
        .where(eq(subscribers.id, person.id));
    }

    return c.json(
      { ok: true, confirmationSent: confirming },
      201,
      corsHeaders(decision.echo),
    );
  });

  /**
   * Plain HTML for a form that joins several lists at once.
   *
   * The embed is one script tag per list, which is right for a site nobody
   * can rebuild. This is the other half the page has always promised: markup
   * somebody pastes into their own template, styled by their own stylesheet,
   * with no second script arriving from anywhere. The generator existed and
   * nothing called it, so "choose the lists a signup joins" was true of a
   * function and of no screen.
   */
  ctx.app.get(
    "/api/newsletter/forms/html",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const wanted = (c.req.query("lists") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (wanted.length === 0) {
        return c.json({ error: "tick at least one list" }, 400);
      }

      /*
       * Theirs, and public. An id from the browser that belongs to another
       * business would otherwise put that business's list in somebody's
       * markup, and a form with none of them subscribes nobody.
       */
      const rows = (await publicLists(orgId)).filter((l) =>
        wanted.includes(l.id),
      );
      if (rows.length === 0) return c.json({ error: "not found" }, 404);

      const base = baseUrl();
      // A name is asked for when any chosen list feeds the CRM, whatever the
      // query says: one form cannot ask for a name for one list and not
      // another.
      const askName =
        c.req.query("askName") === "false"
          ? rows.some((l) => l.createContact)
          : true;

      return c.json({
        html: formHtml(
          base,
          rows.map((l) => ({ id: l.id, name: l.name })),
          { askName },
        ),
        askName,
        lists: rows.map((l) => ({ id: l.id, name: l.name })),
      });
    },
  );

  /**
   * What the Forms screen needs: the public lists, and where the hosted
   * subscription page lives.
   */
  ctx.app.get(
    "/api/newsletter/forms",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await publicLists(orgId);
      const base = baseUrl();

      return c.json({
        lists: rows.map((l) => ({
          id: l.id,
          name: l.name,
          optin: l.optin,
          createContact: l.createContact,
          askName: l.askName,
          publicKey: l.publicKey,
          allowedOrigins: l.allowedOrigins,
        })),
        subscriptionPage: `${base}/newsletter/subscribe`,
        baseUrl: base,
        // So the screen can say plainly whether the per-list CRM switch will
        // do anything on this instance, rather than offering a dead control.
        crmInstalled: ctx.entitled({ module: "crm" }),
      });
    },
  );
}

/**
 * A signup becoming a CRM contact, when the list says so.
 *
 * Called from the public subscribe path. Three conditions, all of which have
 * to hold: some list being joined says so, the CRM is installed, and there is
 * not already a contact with that address. The third matters most — a customer
 * who subscribes is one person, and a second row is exactly the mess the
 * subscriber/contact split exists to avoid.
 *
 * "That address" means any address the contact has, and folded on both sides.
 * This used to fold only the column and trust the caller to have lowered the
 * value, which is a rule two of the three callers happened to keep; and it
 * read the primary column alone, so a contact whose duplicate had been merged
 * away was invisible under the address they were merged in under.
 */
export async function maybeCreateContact(
  ctx: ModuleContext,
  organizationId: string,
  joined: { createContact: boolean }[],
  email: string,
  name: string | null,
): Promise<string | null> {
  if (!joined.some((l) => l.createContact)) return null;
  // The CRM is a separate module and may simply not be here. Asking the
  // entitlement rather than catching a database error keeps this a decision
  // rather than an accident.
  if (!ctx.entitled({ module: "crm" })) return null;

  try {
    const [existing] = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, organizationId),
          contactHasEmail(email),
        ),
      )
      .limit(1);
    if (existing) return existing.id;

    const [created] = await db
      .insert(schema.contacts)
      .values({
        organizationId,
        // Without a name this is the address, which is honest about what is
        // known — better than a blank row nobody can identify in a list.
        name: name || email,
        email,
        kind: "lead",
        // They gave an address on a signup form. That is consent to be mailed
        // the newsletter, and recording it here is the whole point of the
        // column.
        hasNewsletter: true,
      })
      .returning({ id: schema.contacts.id });
    return created?.id ?? null;
  } catch (err) {
    // A signup must not fail because the CRM half went wrong. The subscriber
    // is the thing the visitor asked for; the contact is a convenience.
    console.warn(
      `[newsletter] could not create a contact: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}
