import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  ilike,
  inArray,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { recordConsent } from "@sentrello/db/consent";
import { contactHasEmail } from "@sentrello/db/crm";
import {
  RequestFieldError,
  asChoice,
  asFlag,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { normalizeOrigin } from "@sentrello/module-sdk";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import {
  lists,
  newsletterSettings,
  subscribers,
  subscriptions,
} from "./schema";
import { settingsFor } from "./sending";

/**
 * Lists, and the people on them.
 *
 * The two screens a newsletter is mostly used through. Everything here is
 * scoped to the organization twice — once in the query and once when a row is
 * looked up by id — because a guessed id must never reach another business's
 * mailing list, which is the one thing in this module that is worth stealing.
 */

/**
 * Shaped like an id, before it reaches a query.
 *
 * Exported because a second copy is a second place to get it wrong, and
 * because Postgres raises on a malformed uuid rather than returning nothing
 * — an unvalidated query parameter is a 500 on somebody's screen.
 */
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A route parameter, or null if it is not even shaped like an id.
 *
 * Exported because the signup forms need exactly this: a guessed id must never
 * reach another business's list, and a second way of reading an id is a second
 * place for that rule to be got wrong.
 */
export const idFrom = (c: RouteContext, name = "id") => {
  const value = c.req.param(name);
  return value && UUID.test(value) ? value : null;
};

/** An unguessable id for the links a subscriber receives. */
/**
 * The labels a business files a list under, cleaned.
 *
 * Trimmed, de-duplicated, capped, and never a blank. Tags are typed by hand
 * into a free field, so "Team", "team " and "team" all arrive meaning one
 * thing and would otherwise be three.
 */
export function cleanTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  // A list of words; anything else used to empty the tags and answer 200.
  if (!Array.isArray(value)) {
    throw new RequestFieldError("tags", "tags has to be a list of words");
  }
  const out: string[] = [];
  for (const raw of value) {
    const tag = asText(raw, "tags").trim().slice(0, 40);
    if (!tag) continue;
    if (!out.some((t) => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
  }
  return out.slice(0, 12);
}

/**
 * The sites allowed to show a list's form, as bare hosts.
 *
 * `example.com`, `https://example.com/path` and `*.example.com` all mean the
 * same site to whoever types them, and none of them is what an Origin header
 * looks like. The SDK's normaliser is the one the CRM's forms use.
 */
export function cleanOrigins(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  // A list of text, or a 400 naming it: `{}` cleared every allowed site.
  if (!Array.isArray(value)) {
    throw new RequestFieldError(
      "allowedOrigins",
      "allowedOrigins has to be a list.",
    );
  }
  const out: string[] = [];
  for (const [i, raw] of value.slice(0, 20).entries()) {
    const host = normalizeOrigin(
      asTextOrNothing(raw, `allowedOrigins[${i}]`) ?? "",
    );
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

export function newToken(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * Somebody, found or made.
 *
 * By email, because that is what a mailing list is keyed by, and because the
 * same person subscribing twice from two forms is one person. An existing
 * subscriber keeps their name and their attributes unless something better
 * arrives — a form that sends only an address must not blank the name a
 * previous one gave.
 */
/**
 * Whether this address is allowed to subscribe at all.
 *
 * An allow-list, where a business has set one, is the stricter rule and wins:
 * "only these domains" means only those, and a blocklist alongside it would be
 * a rule about domains that were already refused.
 *
 * Exported so the public form and the embed both ask the same question. Two
 * places deciding who may subscribe is one place too many.
 */
export function domainAllowed(
  email: string,
  settings: { domainAllowlist: string[]; domainBlocklist: string[] },
): boolean {
  const domain = email.split("@").pop()?.trim().toLowerCase() ?? "";
  if (!domain) return false;
  if (settings.domainAllowlist.length > 0) {
    return settings.domainAllowlist.includes(domain);
  }
  return !settings.domainBlocklist.includes(domain);
}

export async function upsertSubscriber(
  organizationId: string,
  input: {
    email: string;
    name?: string | null;
    attribs?: Record<string, unknown>;
  },
  /**
   * Who is asking, with no default.
   *
   * A public form proves nothing about who typed the address, so a stranger
   * may fill a blank name and change nothing else. The name is printed at the
   * top of every campaign this business sends that person; before 10 October
   * 2026 anybody could rewrite it — "Your account is locked" — from the
   * subscribe page or an embedded form. Staff, an import and the API with a key
   * are the business speaking, and may correct what it holds.
   */
  by: "stranger" | "business",
): Promise<typeof subscribers.$inferSelect> {
  const email = input.email.trim().toLowerCase();

  /**
   * Checked here rather than at each caller.
   *
   * Everything that creates a subscriber comes through this — the public page,
   * the embed, the import, the admin screen — and a rule enforced at three of
   * those four is a rule with a way round it.
   */
  const settings = await settingsFor(organizationId);
  if (!domainAllowed(email, settings)) {
    throw new RangeError("that email domain cannot subscribe here");
  }

  const [existing] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, organizationId),
        eq(subscribers.email, email),
      ),
    )
    .limit(1);

  if (existing) {
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    const trusted = by === "business";
    if (input.name?.trim() && (trusted || !existing.name?.trim())) {
      patch.name = input.name.trim();
    }
    if (trusted && input.attribs && Object.keys(input.attribs).length > 0) {
      patch.attribs = { ...existing.attribs, ...input.attribs };
    }
    const [updated] = await db
      .update(subscribers)
      .set(patch)
      .where(eq(subscribers.id, existing.id))
      .returning();
    return updated ?? existing;
  }

  /**
   * The same person in the book of customers, when they are already in it.
   *
   * A subscriber is not a customer — most of them gave an address on a website
   * and nothing else — but one who *is* should be one person on two screens
   * rather than two people who share an email address.
   *
   * Every address a contact has, not the primary one alone: somebody who
   * subscribes from their work address is the customer whose personal address
   * the business already has, and a contact merged last week carries their old
   * primary in the list beside the new one.
   */
  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, organizationId),
        contactHasEmail(email),
      ),
    )
    .limit(1);

  const [made] = await db
    .insert(subscribers)
    .values({
      organizationId,
      email,
      name: input.name?.trim() || null,
      attribs: input.attribs ?? {},
      contactId: contact?.id ?? null,
      token: newToken(),
    })
    .returning();
  if (!made) throw new Error("subscriber insert returned no row");
  return made;
}

/**
 * Puts somebody on a list, at the standing the list's own rules allow.
 *
 * A double opt-in list starts everybody unconfirmed however they arrived —
 * including an import — because the point of the list is that nobody is
 * written to until they have said yes. Somebody who previously unsubscribed
 * and comes back through a form is subscribed again; somebody who unsubscribed
 * and is then bulk-imported is not, because that is how a business ends up
 * mailing people who asked it to stop.
 *
 * Returns the standing it left them at, so a caller knows whether a
 * confirmation has to go: a returning address on a single opt-in list needs
 * one as much as anybody on a double opt-in list does.
 */
export async function subscribe(
  organizationId: string,
  subscriberId: string,
  listId: string,
  args: {
    optin: string;
    byRequest: boolean;
    /**
     * How this reached us, for the consent record.
     *
     * A subscription's status says somebody is on a list. It does not say they
     * agreed to be, and GDPR Article 7(1) asks the business to demonstrate
     * exactly that. `recordOptinIp` has been a setting on the settings screen
     * since the module was written and nothing has ever read it, so a business
     * that switched it on got nothing for it.
     */
    source?: "form" | "import" | "staff" | "api";
    evidence?: Record<string, unknown>;
    actor?: { id: string; name?: string | null } | null;
  },
): Promise<string> {
  const [existing] = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.subscriberId, subscriberId),
        eq(subscriptions.listId, listId),
      ),
    )
    .limit(1);

  /*
   * Coming back after a stop needs a click, whatever the list's setting says.
   *
   * Nothing on the public form proves the person typing an address owns it. On a
   * single opt-in list that made a previous unsubscribe reversible by anybody: type
   * somebody's address, and `byRequest` put them straight back to `confirmed` and
   * into the next campaign. "They are standing here asking again" is the right
   * instinct and it was never checked.
   *
   * So a return is unconfirmed until the inbox answers. A first-time subscriber on
   * a single opt-in list is unaffected — there is nothing to reverse, and making
   * them confirm would be a different product.
   */
  const returning = existing?.status === "unsubscribed";
  const status =
    args.optin === "double" || (returning && args.byRequest)
      ? "unconfirmed"
      : "confirmed";

  if (!existing) {
    await db.insert(subscriptions).values({
      organizationId,
      subscriberId,
      listId,
      status,
    });
    await noteConsent(organizationId, subscriberId, listId, args);
    return status;
  }

  if (existing.status === "unsubscribed" && !args.byRequest) {
    return existing.status;
  }
  if (existing.status === "confirmed") return existing.status;

  await db
    .update(subscriptions)
    .set({ status, updatedAt: new Date() })
    .where(eq(subscriptions.id, existing.id));
  await noteConsent(organizationId, subscriberId, listId, args);
  return status;
}

/**
 * Writing down that they agreed, and what to.
 *
 * Named with the list, because "agreed to marketing" is not what a person
 * consented to — they consented to *this* list, and an access request that
 * cannot say which one has not answered anything.
 *
 * The address is kept only where the business asked for it. It is personal
 * data in its own right, so collecting it by default to prove a point about
 * privacy would be its own small joke.
 */
async function noteConsent(
  organizationId: string,
  subscriberId: string,
  listId: string,
  args: {
    source?: "form" | "import" | "staff" | "api";
    evidence?: Record<string, unknown>;
    actor?: { id: string; name?: string | null } | null;
  },
): Promise<void> {
  const [list] = await db
    .select({ name: lists.name })
    .from(lists)
    .where(eq(lists.id, listId))
    .limit(1);
  const [person] = await db
    .select({ email: subscribers.email })
    .from(subscribers)
    .where(eq(subscribers.id, subscriberId))
    .limit(1);

  const [settings] = await db
    .select({ recordOptinIp: newsletterSettings.recordOptinIp })
    .from(newsletterSettings)
    .where(eq(newsletterSettings.organizationId, organizationId))
    .limit(1);

  // Built with the address rather than stripped of it, so the default is to
  // hold nothing: a line that removes it can be deleted by accident and leaves
  // an instance quietly collecting addresses it was told not to.
  const { ip, ...rest } = args.evidence ?? {};
  const evidence: Record<string, unknown> = {
    ...rest,
    list: list?.name ?? listId,
    ...(settings?.recordOptinIp && ip ? { ip } : {}),
  };

  await recordConsent({
    organizationId,
    subject: {
      kind: "subscriber",
      id: subscriberId,
      label: person?.email ?? null,
    },
    purpose: "marketing.email",
    granted: true,
    source: args.source ?? "form",
    evidence,
    actor: args.actor ?? null,
  });
}

/**
 * How many opt-in emails one press of the list-wide button sends.
 *
 * The send happens inside the request — the module's own job queue takes a
 * cron and not an ad-hoc push — so this is the ceiling that keeps a browser
 * from waiting on four thousand SMTP round trips. The reply says how many
 * are left, so the rest is another press rather than a silence.
 *
 * Known limit: in-request batch of 100, ten at a time. If somebody imports a
 * list big enough for this to be a nuisance, it wants a queued job, not a
 * bigger number.
 */
const BULK_CONFIRMATIONS = 100;

/**
 * The "press this to confirm" email, sent again.
 *
 * One function for both doors — one subscriber, or everybody still waiting
 * on a list — because "which lists does this mail name" is the part that is
 * easy to get differently wrong in two places. It names every list that
 * person is still unconfirmed on, which is what the public signup page does.
 *
 * Ten at a time rather than all at once or one after another: a hundred
 * simultaneous connections is a mail server refusing them, and a hundred in
 * sequence is a request somebody's browser gives up on.
 */
async function resendConfirmations(
  organizationId: string,
  people: (typeof subscribers.$inferSelect)[],
  businessName: (organizationId: string) => Promise<string>,
): Promise<number> {
  const { sendConfirmation } = await import("./public");
  let sent = 0;

  for (let at = 0; at < people.length; at += 10) {
    const batch = await Promise.all(
      people.slice(at, at + 10).map(async (person) => {
        const waiting = await db
          .select({ id: lists.id, name: lists.name })
          .from(subscriptions)
          .innerJoin(lists, eq(lists.id, subscriptions.listId))
          .where(
            and(
              eq(subscriptions.subscriberId, person.id),
              eq(subscriptions.status, "unconfirmed"),
              eq(lists.organizationId, organizationId),
            ),
          );
        if (waiting.length === 0) return 0;
        // Failures are logged and swallowed inside, the same as on signup: a
        // mail server having a bad afternoon must not turn a resend of a
        // hundred into an error page after the first eleven. What it does do
        // is count honestly — this used to say it had sent forty-three
        // confirmations on an instance that sent none of them.
        return (await sendConfirmation(
          organizationId,
          person,
          waiting,
          businessName,
        ))
          ? 1
          : 0;
      }),
    );
    sent += batch.reduce<number>((total, one) => total + one, 0);
  }

  return sent;
}

export function registerLists(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
  businessName: (organizationId: string) => Promise<string>,
) {
  ctx.app.get(
    "/api/newsletter/lists",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /**
       * Archived lists are hidden unless asked for by name.
       *
       * `?archived=1` is the "View archived" screen. Anything else is the
       * working list, which is the point of archiving: a business with forty
       * finished lists should not scroll past them to find this month's.
       */
      const wantArchived = c.req.query("archived") === "1";
      const q = (c.req.query("q") ?? "").trim();
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * How the page is ordered. An allow-list, the same shape as the
       * subscribers list: anything not on it falls back to the default
       * rather than being interpolated into an order-by, which is a query
       * somebody else gets to write.
       */
      const direction = c.req.query("order") === "desc" ? desc : asc;
      const sortFields = {
        name: direction(lists.name),
        createdAt: direction(lists.createdAt),
        visibility: direction(lists.visibility),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "name";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.name;

      const where = and(
        eq(lists.organizationId, orgId),
        eq(lists.archived, wantArchived),
        q
          ? or(
              ilike(lists.name, `%${q}%`),
              // Tags are a business's own filing for a list — "internal",
              // "event" — and the old screen searched them alongside the
              // name. Spelt out with `jsonb_array_elements_text` rather than
              // a containment operator: the value is a substring match, not
              // an exact one, and this is the same pattern the shop's origin
              // lookup already uses for the same reason.
              //
              // The alias is `t`, not `tag`: this table carries a dead
              // column literally named `tag` (see its definition above), and
              // an alias of the same name resolves to that outer column —
              // always null — instead of the subquery's row, so the whole
              // search silently matched nothing.
              sql`exists (
                select 1 from jsonb_array_elements_text(${lists.tags}) as t
                where t ilike ${`%${q}%`}
              )`,
            )
          : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(lists)
        .where(where);

      const rows = await db
        .select()
        .from(lists)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(lists.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      /**
       * How many are on each, by standing.
       *
       * One grouped query rather than one per list. "How many people would
       * this reach" is the only question anybody has about a list, and a
       * screen that cannot answer it is a screen nobody trusts. Scoped to
       * this page's rows now that the endpoint pages, the same way the
       * campaigns list scopes its views and clicks.
       */
      const ids = rows.map((r) => r.id);
      const counts = ids.length
        ? await db
            .select({
              listId: subscriptions.listId,
              status: subscriptions.status,
              total: sql<number>`count(*)::int`,
            })
            .from(subscriptions)
            .where(
              and(
                eq(subscriptions.organizationId, orgId),
                inArray(subscriptions.listId, ids),
              ),
            )
            .groupBy(subscriptions.listId, subscriptions.status)
        : [];

      return c.json({
        lists: rows.map((list) => {
          const mine = counts.filter((c2) => c2.listId === list.id);
          const at = (status: string) =>
            mine.find((m) => m.status === status)?.total ?? 0;
          return {
            ...list,
            confirmed: at("confirmed"),
            unconfirmed: at("unconfirmed"),
            unsubscribed: at("unsubscribed"),
          };
        }),
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  ctx.app.post(
    "/api/newsletter/lists",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a list needs a name" }, 400);

      const [made] = await db
        .insert(lists)
        .values({
          organizationId: orgId,
          name,
          description: asText(body.description, "description").trim() || null,
          visibility: asChoice(
            body.visibility,
            "visibility",
            ["public", "private"],
            "private",
          ),
          optin: asChoice(body.optin, "optin", ["single", "double"], "single"),
          tags: cleanTags(body.tags),
          // `asFlag`: anything not literally true used to be false, so `{}`
          // switched the name box off without a word.
          archived: asFlag(body.archived, "archived", false),
          createContact: asFlag(body.createContact, "createContact", false),
          askName: asFlag(body.askName, "askName", true),
          // Every list is embeddable from the moment it exists; there is no
          // second step to forget.
          publicKey: newToken(),
          allowedOrigins: cleanOrigins(body.allowedOrigins),
        })
        .onConflictDoNothing()
        .returning();
      if (!made) {
        return c.json({ error: "a list already has that name" }, 409);
      }
      return c.json({ list: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/newsletter/lists/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "a list needs a name" }, 400);
        patch.name = name;
      }
      if (body.description !== undefined) {
        patch.description =
          asText(body.description, "description").trim() || null;
      }
      if (body.visibility !== undefined) {
        patch.visibility = asChoice(body.visibility, "visibility", [
          "public",
          "private",
        ]);
      }
      /**
       * Turning single opt-in into double does not un-confirm anybody.
       *
       * They agreed under the rules that applied when they joined, and
       * rewriting their standing would silently stop a business writing to
       * people who never asked it to stop.
       */
      if (body.optin !== undefined) {
        patch.optin = asChoice(body.optin, "optin", ["single", "double"]);
      }
      if (body.tags !== undefined) patch.tags = cleanTags(body.tags);
      if (body.allowedOrigins !== undefined) {
        patch.allowedOrigins = cleanOrigins(body.allowedOrigins);
      }
      /**
       * Archiving hides a list; it does not touch anybody on it.
       *
       * The subscriptions stay, the history stays, and unarchiving puts it
       * back exactly as it was. Deleting was the only option before, and a
       * business that wanted a finished list out of the way had to lose it.
       */
      if (body.archived !== undefined) {
        patch.archived = asFlag(body.archived, "archived", false);
      }
      if (body.askName !== undefined) {
        patch.askName = asFlag(body.askName, "askName", false);
      }
      if (body.createContact !== undefined) {
        patch.createContact = asFlag(
          body.createContact,
          "createContact",
          false,
        );
      }

      const [updated] = await db
        .update(lists)
        .set(patch)
        .where(and(eq(lists.id, id), eq(lists.organizationId, orgId)))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ list: updated });
    },
  );

  /**
   * Removing a list takes its subscriptions and leaves the people.
   *
   * Somebody on three lists who is taken off one is still a subscriber. The
   * alternative — deleting the person with the list — throws away consent
   * records a business may have to produce.
   */
  ctx.app.delete(
    "/api/newsletter/lists/:id",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [mine] = await db
        .select({ id: lists.id })
        .from(lists)
        .where(and(eq(lists.id, id), eq(lists.organizationId, orgId)))
        .limit(1);
      if (!mine) return c.json({ error: "not found" }, 404);

      await db.delete(subscriptions).where(eq(subscriptions.listId, id));
      await db.delete(lists).where(eq(lists.id, id));
      return c.json({ ok: true });
    },
  );

  /**
   * The opt-in email, sent again, to everybody on this list still waiting.
   *
   * The first thing a business does with a double opt-in list is import its
   * spreadsheet onto it. Every one of those people lands `unconfirmed`, and
   * `sendConfirmation` was called from exactly two places — the public
   * subscribe page and the embedded form — so none of them was ever written
   * to and no screen could say why or fix it. They were permanently
   * unmailable, on the list the business had just paid to move.
   *
   * `newsletter:send` rather than `update`, because this puts mail in
   * strangers' inboxes.
   */
  ctx.app.post(
    "/api/newsletter/lists/:id/confirmations",
    requireSession(),
    requirePermission({ newsletter: ["send"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [list] = await db
        .select()
        .from(lists)
        .where(and(eq(lists.id, id), eq(lists.organizationId, orgId)))
        .limit(1);
      if (!list) return c.json({ error: "not found" }, 404);
      if (list.optin !== "double") {
        // A single opt-in list confirms nobody, so there is no mail to send
        // and a button that appeared to do something would be a lie.
        return c.json(
          { error: "this list does not ask anybody to confirm" },
          409,
        );
      }

      const waiting = await db
        .select({ subscriber: subscribers })
        .from(subscriptions)
        .innerJoin(subscribers, eq(subscribers.id, subscriptions.subscriberId))
        .where(
          and(
            eq(subscriptions.listId, list.id),
            eq(subscriptions.status, "unconfirmed"),
            // Never the blocklist. Somebody who asked to be left alone is
            // not somebody to remind about a list they never joined.
            eq(subscribers.status, "enabled"),
          ),
        )
        .limit(BULK_CONFIRMATIONS + 1);

      // Said, not counted as nobody waiting: with no address configured no
      // confirmation can carry a link that opens anything.
      if (!configuredBaseUrl()) {
        return c.json(
          { error: "set this instance's address before sending confirmations" },
          409,
        );
      }
      const sent = await resendConfirmations(
        orgId,
        waiting.slice(0, BULK_CONFIRMATIONS).map((row) => row.subscriber),
        businessName,
      );
      return c.json({
        sent,
        // Said rather than silently truncated: a list of four thousand takes
        // several presses, and a business that was not told would assume the
        // rest had gone.
        remaining: Math.max(0, waiting.length - BULK_CONFIRMATIONS),
      });
    },
  );

  // --- subscribers ---------------------------------------------------------

  ctx.app.get(
    "/api/newsletter/subscribers",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const q = (c.req.query("q") ?? "").trim();
      const listId = c.req.query("listId") ?? "";
      const status = c.req.query("status") ?? "";
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * How the page is ordered. An allow-list, the same shape as the shop's
       * order list: anything not on it falls back to the default rather than
       * being interpolated into an order-by, which is a query somebody else
       * gets to write.
       */
      const direction = c.req.query("order") === "desc" ? desc : asc;
      const sortFields = {
        email: direction(subscribers.email),
        name: direction(subscribers.name),
        createdAt: direction(subscribers.createdAt),
        status: direction(subscribers.status),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "email";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.email;

      /**
       * Searched where the data is.
       *
       * A list of forty thousand addresses is not something to fetch in order
       * to look through it, and forty thousand is an ordinary size for the
       * third year of a newsletter.
       */
      const onList =
        listId && UUID.test(listId)
          ? inArray(
              subscribers.id,
              db
                .select({ id: subscriptions.subscriberId })
                .from(subscriptions)
                .where(eq(subscriptions.listId, listId)),
            )
          : undefined;

      const where = and(
        eq(subscribers.organizationId, orgId),
        q
          ? or(
              ilike(subscribers.email, `%${q}%`),
              ilike(subscribers.name, `%${q}%`),
            )
          : undefined,
        status === "enabled" || status === "blocklisted"
          ? eq(subscribers.status, status)
          : undefined,
        onList,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(subscribers)
        .where(where);

      const rows = await db
        .select()
        .from(subscribers)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(subscribers.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      const memberships = rows.length
        ? await db
            .select({
              subscriberId: subscriptions.subscriberId,
              listId: subscriptions.listId,
              status: subscriptions.status,
              name: lists.name,
            })
            .from(subscriptions)
            .innerJoin(lists, eq(lists.id, subscriptions.listId))
            .where(
              inArray(
                subscriptions.subscriberId,
                rows.map((r) => r.id),
              ),
            )
        : [];

      return c.json({
        subscribers: rows.map((person) => ({
          ...person,
          // The token is a credential. It is never sent to a screen.
          token: undefined,
          lists: memberships
            .filter((m) => m.subscriberId === person.id)
            .map((m) => ({
              listId: m.listId,
              name: m.name,
              status: m.status,
            })),
        })),
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  ctx.app.post(
    "/api/newsletter/subscribers",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const email = asText(body.email, "email").trim();
      if (!email.includes("@")) {
        return c.json({ error: "that is not an email address" }, 400);
      }

      const person = await upsertSubscriber(
        orgId,
        {
          email,
          name: asTextOrNothing(body.name, "name"),
          attribs:
            body.attribs && typeof body.attribs === "object"
              ? (body.attribs as Record<string, unknown>)
              : undefined,
        },
        "business",
      );

      const listIds = Array.isArray(body.listIds)
        ? body.listIds.filter(
            (id): id is string => typeof id === "string" && UUID.test(id),
          )
        : [];
      if (listIds.length > 0) {
        const chosen = await db
          .select({ id: lists.id, optin: lists.optin })
          .from(lists)
          .where(
            and(eq(lists.organizationId, orgId), inArray(lists.id, listIds)),
          );
        for (const list of chosen) {
          await subscribe(orgId, person.id, list.id, {
            optin: list.optin,
            // Added by the business, not asked for by the person: an existing
            // unsubscribe stands.
            byRequest: false,
            // And the record says so. "A member of staff put them on this
            // list" is a different claim from "they asked", and only one of
            // them is consent.
            source: "staff",
            actor: {
              id: c.get("session").user.id,
              name: c.get("session").user.name ?? c.get("session").user.email,
            },
          });
        }
      }

      return c.json({ subscriber: { ...person, token: undefined } }, 201);
    },
  );

  ctx.app.patch(
    "/api/newsletter/subscribers/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * Which lists somebody is on has its own route, because each list
       * keeps its own consent; sent here, as the create takes it, it was
       * answered 200 and nobody was added or removed.
       */
      refuseUnwritable(body, {
        listIds:
          "are changed at POST /api/newsletter/subscribers/:id/lists, which records each list's consent",
      });
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) {
        patch.name = asText(body.name, "name").trim() || null;
      }
      if (body.status !== undefined) {
        patch.status = asChoice(body.status, "status", [
          "enabled",
          "blocklisted",
        ]);
      }
      /**
       * The attributes, replaced rather than merged.
       *
       * Merging is what `upsertSubscriber` does, because a form sending one
       * field must not blank what another form gave. This is a person
       * editing the whole set, and a merge here would make removing one
       * attribute impossible — which is the half of the job the segment
       * builder makes somebody want.
       */
      if (body.attribs !== undefined) {
        if (
          !body.attribs ||
          typeof body.attribs !== "object" ||
          Array.isArray(body.attribs)
        ) {
          return c.json(
            { error: "attribs has to be an object of names and values" },
            400,
          );
        }
        patch.attribs = body.attribs;
      }
      /**
       * And the address itself.
       *
       * The editor has had an Email field since it was written and this
       * route never looked at it, so typing a correction and pressing Save
       * did nothing at all and said it had worked. Lower-cased and checked
       * against the domain rules, the same as every other door in.
       */
      if (body.email !== undefined) {
        const email = asText(body.email, "email").trim().toLowerCase();
        if (!email.includes("@")) {
          return c.json({ error: "that is not an email address" }, 400);
        }
        if (!domainAllowed(email, await settingsFor(orgId))) {
          return c.json(
            { error: "that email domain cannot subscribe here" },
            400,
          );
        }
        patch.email = email;
      }

      let updated: typeof subscribers.$inferSelect | undefined;
      try {
        [updated] = await db
          .update(subscribers)
          .set(patch)
          .where(
            and(eq(subscribers.id, id), eq(subscribers.organizationId, orgId)),
          )
          .returning();
      } catch {
        // One address is one person here, by a unique index. Renaming
        // somebody onto an address already on the books is a merge, which is
        // not this route's job and must not read as a save that worked.
        return c.json({ error: "somebody else already has that address" }, 409);
      }
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ subscriber: { ...updated, token: undefined } });
    },
  );

  /**
   * One person's opt-in email, sent again.
   *
   * The other half of the list-wide resend, and the one that answers "this
   * customer says they never got it". Every list they are still waiting on
   * goes in the one mail, which is what the public page does — two mails
   * naming one list each would be two chances to ignore.
   */
  ctx.app.post(
    "/api/newsletter/subscribers/:id/confirmation",
    requireSession(),
    requirePermission({ newsletter: ["send"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [person] = await db
        .select()
        .from(subscribers)
        .where(
          and(eq(subscribers.id, id), eq(subscribers.organizationId, orgId)),
        )
        .limit(1);
      if (!person) return c.json({ error: "not found" }, 404);
      if (person.status !== "enabled") {
        return c.json(
          { error: "this address is blocklisted and is never written to" },
          409,
        );
      }

      // Said, not counted as nobody waiting: with no address configured no
      // confirmation can carry a link that opens anything.
      if (!configuredBaseUrl()) {
        return c.json(
          { error: "set this instance's address before sending confirmations" },
          409,
        );
      }
      const sent = await resendConfirmations(orgId, [person], businessName);
      if (sent === 0) {
        return c.json(
          { error: "they are not waiting to confirm anything" },
          409,
        );
      }
      return c.json({ sent });
    },
  );

  /** Putting somebody on a list, or taking them off it, from the screen. */
  ctx.app.post(
    "/api/newsletter/subscribers/:id/lists",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const listId = asText(body.listId, "listId");
      if (!id || !UUID.test(listId)) {
        return c.json({ error: "not found" }, 404);
      }

      const [person] = await db
        .select({ id: subscribers.id })
        .from(subscribers)
        .where(
          and(eq(subscribers.id, id), eq(subscribers.organizationId, orgId)),
        )
        .limit(1);
      const [list] = await db
        .select({ id: lists.id, optin: lists.optin })
        .from(lists)
        .where(and(eq(lists.id, listId), eq(lists.organizationId, orgId)))
        .limit(1);
      if (!person || !list) return c.json({ error: "not found" }, 404);

      if (body.status === "unsubscribed") {
        await db
          .update(subscriptions)
          .set({ status: "unsubscribed", updatedAt: new Date() })
          .where(
            and(
              eq(subscriptions.subscriberId, person.id),
              eq(subscriptions.listId, list.id),
            ),
          );
        return c.json({ ok: true });
      }

      await subscribe(orgId, person.id, list.id, {
        optin: list.optin,
        byRequest: false,
        source: "staff",
        actor: {
          id: c.get("session").user.id,
          name: c.get("session").user.name ?? c.get("session").user.email,
        },
      });
      return c.json({ ok: true });
    },
  );

  /**
   * Removing somebody entirely.
   *
   * The right somebody has to be forgotten, which is a right in every market
   * this is sold into. Blocklisting is the other answer and is usually the one
   * a business wants — it keeps the address so they are never re-imported.
   */
  ctx.app.delete(
    "/api/newsletter/subscribers/:id",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [mine] = await db
        .select({ id: subscribers.id })
        .from(subscribers)
        .where(
          and(eq(subscribers.id, id), eq(subscribers.organizationId, orgId)),
        )
        .limit(1);
      if (!mine) return c.json({ error: "not found" }, 404);

      await db.delete(subscriptions).where(eq(subscriptions.subscriberId, id));
      await db.delete(subscribers).where(eq(subscribers.id, id));
      return c.json({ ok: true });
    },
  );
}
