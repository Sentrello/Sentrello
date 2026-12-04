import { and, db, eq, not, schema, sql } from "@sentrello/db";
import { recordConsent } from "@sentrello/db/consent";
import { contactHasEmail } from "@sentrello/db/crm";
import {
  asChoice,
  asNumber,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { unsubscribeContact } from "@sentrello/db/unsubscribe";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  callerKey,
  rateLimit,
  secrets,
  timingSafeEqual,
} from "@sentrello/module-sdk";
import { bounces, subscribers, subscriptions } from "./schema";
import { settingsFor } from "./sending";

/**
 * Mail that came back, and what to do about it.
 *
 * Two doors lead here: the business's own screen, where somebody types in an
 * address a provider emailed them about, and the provider's webhook, which
 * says the same thing by machine. Both end at `recordBounce`, so the rules —
 * how many soft bounces before acting, what a complaint does — are decided in
 * exactly one place. A second copy of that judgement is a second place for
 * the two doors to disagree about who got blocklisted.
 */

/**
 * The CRM's tick off, for the contact this subscriber is.
 *
 * Automated mail reads the tick and not these lists, so somebody who stopped
 * everything here, or reported a campaign as spam, was still sent the
 * follow-ups. By the link where there is one, otherwise by the address.
 */
export async function untickContact(
  person: { organizationId: string; contactId: string | null; email: string },
  evidence: Record<string, unknown>,
): Promise<void> {
  const [contact] = await db
    .select({
      id: schema.contacts.id,
      organizationId: schema.contacts.organizationId,
      email: schema.contacts.email,
      name: schema.contacts.name,
    })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, person.organizationId),
        person.contactId
          ? eq(schema.contacts.id, person.contactId)
          : contactHasEmail(person.email),
      ),
    )
    .limit(1);
  if (contact) await unsubscribeContact(contact, evidence);
}

export type BounceKind = "soft" | "hard" | "complaint";

export async function recordBounce(
  organizationId: string,
  args: {
    email: string;
    kind: BounceKind;
    campaignId?: string | null;
    source: string;
    detail?: string | null;
  },
): Promise<{ found: false } | { found: true; acted?: string }> {
  const email = args.email.trim().toLowerCase();
  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, organizationId),
        eq(subscribers.email, email),
      ),
    )
    .limit(1);
  if (!person) return { found: false };

  await db.insert(bounces).values({
    organizationId,
    subscriberId: person.id,
    campaignId: args.campaignId ?? null,
    kind: args.kind,
    source: args.source,
    detail: args.detail || null,
  });

  const settings = await settingsFor(organizationId);
  if (!settings.bounceProcessing) return { found: true };

  /**
   * Each kind of bounce judged on its own terms.
   *
   * One rule for all three was wrong. A soft bounce is a full mailbox and
   * deserves patience; a hard bounce is an address that does not exist and
   * there is nothing to wait for; a complaint is somebody pressing "this is
   * spam", which is a legal signal in every market this sells into and is
   * acted on the first time by default.
   *
   * Counted per kind too, so five soft bounces and one complaint are not six
   * of anything.
   */
  const rule = {
    soft: {
      count: settings.softBounceCount,
      action: settings.softBounceAction,
    },
    hard: {
      count: settings.hardBounceCount,
      action: settings.hardBounceAction,
    },
    complaint: {
      count: settings.complaintCount,
      action: settings.complaintAction,
    },
  }[args.kind];

  if (rule.action === "none") return { found: true };

  const [counted] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(bounces)
    .where(
      and(eq(bounces.subscriberId, person.id), eq(bounces.kind, args.kind)),
    );
  if ((counted?.total ?? 0) < rule.count) return { found: true };

  if (rule.action === "delete") {
    await db
      .delete(subscriptions)
      .where(eq(subscriptions.subscriberId, person.id));
    await db.delete(subscribers).where(eq(subscribers.id, person.id));
    return { found: true, acted: "deleted" };
  }

  if (rule.action === "unsubscribe") {
    // Off every list, and still on the book. They stopped receiving; they
    // did not stop existing, and the record of them asking to stop is the
    // thing that keeps a later import from putting them back.
    const active = await activeListIds(person.id);
    await db
      .update(subscriptions)
      .set({ status: "unsubscribed", updatedAt: new Date() })
      .where(eq(subscriptions.subscriberId, person.id));
    await withdrawConsent(organizationId, person, active, args.kind);
    if (args.kind === "complaint") {
      await untickContact(person, { reason: "bounce:complaint" });
    }
    return { found: true, acted: "unsubscribed" };
  }

  if (rule.action === "blocklist") {
    // A withdrawal by any other name: nothing reaches this address again,
    // and the record has to say why — the same question an unsubscribe
    // link answers, asked by a bounce instead of a click.
    const active = await activeListIds(person.id);
    await db
      .update(subscribers)
      .set({ status: "blocklisted", updatedAt: new Date() })
      .where(eq(subscribers.id, person.id));
    await withdrawConsent(organizationId, person, active, args.kind);
    if (args.kind === "complaint") {
      await untickContact(person, { reason: "bounce:complaint" });
    }
    return { found: true, acted: "blocklisted" };
  }

  // Every action this function knows about is handled above; a value outside
  // the four the settings screen accepts is left as a no-op rather than a
  // guess.
  return { found: true };
}

/** The lists somebody is still actually on, before a bounce takes them off. */
async function activeListIds(subscriberId: string): Promise<string[]> {
  const rows = await db
    .select({ listId: subscriptions.listId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.subscriberId, subscriberId),
        not(eq(subscriptions.status, "unsubscribed")),
      ),
    );
  return rows.map((r) => r.listId);
}

/**
 * The same fact `public.ts`'s own unsubscribe records, reached by a bounce
 * instead of a click.
 *
 * Before this, a person-initiated unsubscribe left a consent record and a
 * bounce-driven one — the more common path, since a complaint defaults to
 * blocklisting on the first occurrence — left none. A regulator asking "prove
 * this person was withdrawn, and when" got an answer for one door and silence
 * for the other, even though both are the same withdrawal.
 */
async function withdrawConsent(
  organizationId: string,
  person: { id: string; email: string },
  listIds: string[],
  kind: BounceKind,
): Promise<void> {
  for (const listId of listIds) {
    await recordConsent({
      organizationId,
      subject: { kind: "subscriber", id: person.id, label: person.email },
      purpose: "marketing.email",
      granted: false,
      source: "api",
      evidence: { list: listId, reason: `bounce:${kind}` },
    });
  }
}

/** One organization per instance today; a webhook carries no session. */
async function soleOrganization(): Promise<string | undefined> {
  const orgs = await db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .limit(2);
  return orgs.length === 1 ? orgs[0]?.id : undefined;
}

/**
 * The provider's bounce webhook.
 *
 * Modelled on Mailgun's event webhook, because its signature scheme — an
 * HMAC-SHA256 of `timestamp + token` under a signing key the business copies
 * out of the provider's screen — is one anything can produce. A business on
 * another provider puts a small relay in front and sends the same shape:
 *
 *   {
 *     "signature": { "timestamp": "…", "token": "…", "signature": "…" },
 *     "event-data": {
 *       "event": "failed" | "complained",
 *       "severity": "permanent" | "temporary",   // for "failed"
 *       "recipient": "somebody@example.com",
 *       "reason": "…"                             // optional
 *     }
 *   }
 *
 * This arrives unauthenticated from the internet, so it is treated the way a
 * door with no lock has to be: anything unsigned, mis-signed, stale, or sent
 * to an instance that never configured a signing key gets the same 404 an
 * unknown path gets. An attacker probing for it learns nothing; a forged
 * event that would blocklist a competitor's whole customer file never
 * reaches the rules.
 *
 * **Deliberately on the public side of the licence gate.** The working
 * screens 404 the moment a licence lapses, but this keeps listening: bounces
 * describe mail that already went, and a webhook that stops during a lapse
 * silently corrupts deliverability data — the module comes back from renewal
 * remembering dead addresses as live and complainers as happy, and resumes
 * mailing both.
 */
/**
 * Tokens already accepted, until their timestamps fall out of the window.
 *
 * Known limit: one process's memory. A restart forgets, and two processes would
 * not share it — move it to a table if this ever runs on more than one.
 */
const usedTokens = new Map<string, number>();

function firstUse(token: string, stamp: number): boolean {
  const now = Date.now() / 1000;
  for (const [seen, at] of usedTokens) {
    if (Math.abs(now - at) > 300) usedTokens.delete(seen);
  }
  if (usedTokens.has(token)) return false;
  usedTokens.set(token, stamp);
  return true;
}

export function registerBounceWebhook(ctx: ModuleContext) {
  ctx.app.post("/newsletter/bounces/webhook", async (c: RouteContext) => {
    // A signature check per request is cheap; the two database reads behind
    // it are not, and an unauthenticated endpoint pays for both on every
    // probe. The provider batches and retries, so a legitimate burst that
    // trips this simply arrives a minute later.
    const limited = rateLimit(`newsletter-bounce:${callerKey(c)}`, 120, 60_000);
    if (!limited.allowed) {
      return c.json({ error: "slow down" }, 429);
    }

    const orgId = await soleOrganization();
    if (!orgId) return c.notFound();

    const settings = await settingsFor(orgId);
    // No key configured means this endpoint does not exist yet — not a
    // different error an attacker can tell apart from the misses above.
    if (!settings.bounceWebhookKey) return c.notFound();
    let key: string;
    try {
      key = secrets.open(settings.bounceWebhookKey);
    } catch {
      return c.notFound();
    }
    // An empty key is a signature anybody can compute. The settings screen
    // refuses one, but the row is the thing being trusted here.
    if (!key.trim()) return c.notFound();

    const body = (await c.req.json().catch(() => null)) as {
      signature?: { timestamp?: string; token?: string; signature?: string };
      "event-data"?: {
        event?: string;
        severity?: string;
        recipient?: string;
        reason?: string;
      };
    } | null;

    const sig = body?.signature;
    // Strings, each of them: a number where the signature belongs reached
    // `toLowerCase` and answered 500 rather than the 404 every miss gets.
    if (
      typeof sig?.timestamp !== "string" ||
      typeof sig.token !== "string" ||
      typeof sig.signature !== "string" ||
      !sig.timestamp ||
      !sig.token ||
      !sig.signature
    ) {
      return c.notFound();
    }

    // The timestamp is signed, so a captured request cannot be replayed next
    // week to re-bounce an address somebody has since fixed.
    // Unreadable is unsigned, and answered as nothing is here.
    let stamp: number;
    try {
      stamp = asNumber(sig.timestamp, "timestamp");
    } catch {
      return c.notFound();
    }
    const age = Math.abs(Date.now() / 1000 - stamp);
    if (age > 300) return c.notFound();

    const expected = new Bun.CryptoHasher("sha256", key)
      .update(`${sig.timestamp}${sig.token}`)
      .digest("hex");
    if (!timingSafeEqual(expected, sig.signature.toLowerCase())) {
      return c.notFound();
    }
    /*
     * And only once. The signature covers the timestamp and token, not the
     * event, so a signature seen once could carry any recipient for the five
     * minutes above. Found 10 October 2026.
     */
    if (!firstUse(sig.token, stamp)) return c.notFound();

    // Signed and fresh: from here it is the provider talking, and answers
    // can say what happened. A 200 for events this module does not act on,
    // so the provider never retries what will never be taken.
    const event = body?.["event-data"];
    const kind: BounceKind | null =
      event?.event === "complained"
        ? "complaint"
        : event?.event === "failed"
          ? asChoice(
              event.severity,
              "severity",
              ["permanent", "temporary"],
              "temporary",
            ) === "permanent"
            ? "hard"
            : "soft"
          : null;
    const email = (asTextOrNothing(event?.recipient, "recipient") ?? "").trim();
    if (!kind || !email) return c.json({ ok: true, ignored: true });

    const result = await recordBounce(orgId, {
      email,
      kind,
      source: "webhook",
      detail: asTextOrNothing(event?.reason, "reason") || null,
    });
    // An address this module never mailed is not worth a retry loop either.
    if (!result.found) return c.json({ ok: true, ignored: true });
    return c.json({
      ok: true,
      ...(result.acted ? { acted: result.acted } : {}),
    });
  });
}
