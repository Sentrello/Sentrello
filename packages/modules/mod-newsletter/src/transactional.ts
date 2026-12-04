import { randomBytes } from "node:crypto";
import {
  activeOrganizationId,
  isKeyCaller,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, schema } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { EmailMessage } from "@sentrello/email";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { fill, fillSubject } from "./render";
import { newsletterSettings, subscribers, templates } from "./schema";
import { settingsFor } from "./sending";
import { ownAdapter, serverFor } from "./smtp";

/**
 * Sending a transactional template: the route a receipt goes out through.
 *
 * A transactional message is one a person asked for by acting — an order
 * shipped, a booking confirmed. The natural caller is a machine: another
 * module, or the business's own systems. So the route is authenticated with a
 * key rather than a session, addressed by template *name* rather than an id
 * (a name is what a caller's own code knows), and takes its substitutions as
 * an explicit map.
 *
 * **The consent boundary, spelled out.** The newsletter's whole consent model
 * — double opt-in, per-list unsubscribes, imports that never resubscribe —
 * guards *campaigns*. This route is the one door mail can leave through
 * without any of that, so it is built to be useless for marketing:
 *
 * - one message, to one named address, per call — there is no list
 *   parameter, and a body that carries one is refused with an explanation
 *   rather than quietly ignored, because "ignored" is how somebody ships the
 *   bug that mails a list;
 * - only templates of the transactional kind send — a campaign template has
 *   to go out as a campaign, through the machinery that checks who consented;
 * - a blocklisted address is refused. Blocklisting is what the bounce rules
 *   do to complainers and dead addresses, and a receipt does not override it;
 * - nothing is tracked — no pixel, no rewritten links. Tracking is a
 *   marketing obligation this message must not carry.
 *
 * An unsubscribed person still receives transactional mail: they left the
 * marketing lists, and their receipt for an order they placed is not
 * marketing. That distinction is the entire reason the two kinds exist.
 */

export interface TransactionalRequest {
  /** The template's name, as the business named it. */
  template: string;
  /** One address. */
  to: string;
  /** A name for the greeting, when the caller knows one. */
  name?: string | null;
  /** What fills `{{ attribs.… }}` in the body and subject. */
  data?: Record<string, unknown>;
  /** A from-address, when the default is not the right sender. */
  from?: string | null;
}

type Outcome =
  | { ok: true }
  | { error: string; status: 400 | 403 | 404 | 409 | 502 | 503 };

/**
 * The test's hand on the wire, the way `registerForTest` is the SDK's.
 * Everything up to the actual SMTP conversation runs for real.
 */
let deliverOverride: ((msg: EmailMessage) => Promise<void>) | null = null;
export function deliverForTest(
  fn: ((msg: EmailMessage) => Promise<void>) | null,
) {
  deliverOverride = fn;
}

/**
 * Exported on its own so another module can send a receipt without an HTTP
 * hop: the Shop confirming an order, Booking confirming an appointment. They
 * call this with their own organization id; the key is only for callers
 * outside the process.
 */
export async function sendTransactional(
  organizationId: string,
  req: TransactionalRequest,
): Promise<Outcome> {
  const name = String(req.template ?? "").trim();
  if (!name) return { error: "which template", status: 400 };

  const to = String(req.to ?? "").trim();
  if (!to.includes("@")) {
    return { error: "that does not look like an address", status: 400 };
  }

  const byName = await db
    .select()
    .from(templates)
    .where(
      and(
        eq(templates.organizationId, organizationId),
        eq(templates.name, name),
      ),
    );
  if (byName.length === 0) {
    return { error: `there is no template called "${name}"`, status: 404 };
  }
  const matches = byName.filter((t) => t.kind === "transactional");
  if (matches.length === 0) {
    // The boundary, not a technicality: a campaign template sent here would
    // be a campaign that never asked who consented.
    return {
      error: `"${name}" is a campaign template — send it as a campaign, which checks who agreed to receive it`,
      status: 400,
    };
  }
  if (matches.length > 1) {
    // Guessing between two templates is sending somebody the wrong receipt.
    return {
      error: `two templates are called "${name}" — rename one`,
      status: 409,
    };
  }
  const template = matches[0];
  if (!template) return { error: "not found", status: 404 };
  const subject = template.subject?.trim();
  if (!subject) {
    return {
      error: `give "${name}" a subject before sending it`,
      status: 400,
    };
  }

  /**
   * The recipient need not be a subscriber — a receipt goes to whoever
   * bought, not to whoever signed up. But where they are one and the bounce
   * rules have blocklisted them, the refusal stands: that status means their
   * address is dead or they pressed "this is spam", and no message is worth
   * sending into either.
   */
  const [person] = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, organizationId),
        eq(subscribers.email, to.toLowerCase()),
      ),
    )
    .limit(1);
  if (person?.status === "blocklisted") {
    return { error: "that address is blocklisted", status: 403 };
  }

  const data: Record<string, unknown> = {};
  if (req.data && typeof req.data === "object") {
    for (const [key, value] of Object.entries(req.data)) {
      if (value !== undefined && value !== null) data[key] = String(value);
    }
  }

  const settings = await settingsFor(organizationId);
  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, organizationId))
    .limit(1);
  const base = configuredBaseUrl() ?? "";
  const ctx = {
    recipient: {
      email: to,
      name: req.name ?? person?.name ?? null,
      token: person?.token ?? "",
      // The subscriber's own attributes underneath, the caller's on top: the
      // caller is describing this message, and this message wins.
      attribs: { ...(person?.attribs ?? {}), ...data },
    },
    campaignName: name,
    subject,
    businessName: settings.fromName ?? org?.name ?? "",
    baseUrl: base,
    archiveUrl: null,
    // Not injected here — this route never calls `wrap`, only `fill`, so a
    // transactional template gets the address only if it asked for it by
    // name. A receipt is not the commercial mail CAN-SPAM's address
    // requirement is about.
    businessAddress: settings.businessAddress,
  };

  // Filled through the same substitution the campaigns use — every value
  // escaped, unknown placeholders left visible. No tracking of any kind.
  const html = fill(template.body, ctx);
  const filledSubject = fillSubject(subject, ctx);

  /**
   * The platform's mail first, the module's bulk servers only as a fallback —
   * the reverse of a campaign. The module's own servers exist so marketing
   * cannot damage the reputation that carries receipts and password resets;
   * routing receipts through the marketing server by default would undo that.
   */
  const own = mailConfigured()
    ? null
    : await serverFor(organizationId, req.from ?? settings.fromEmail ?? null);
  const mail = mailConfigured() ? emailAdapter() : await ownAdapter(own);
  if (!mail) {
    return {
      error: "this instance has no email provider configured",
      status: 503,
    };
  }

  const message: EmailMessage = {
    to,
    subject: filledSubject,
    html,
    from: req.from ?? undefined,
  };
  try {
    await (deliverOverride ? deliverOverride(message) : mail.send(message));
  } catch (err) {
    return {
      error: `the mail server refused it: ${(err as Error).message ?? err}`,
      status: 502,
    };
  }
  return { ok: true };
}

/** SHA-256 of the key: compared, never read back. */
const hashKey = (key: string) =>
  new Bun.CryptoHasher("sha256").update(key).digest("hex");

/**
 * Parameters a marketing send would need, refused by name.
 *
 * Ignoring them would accept a request that plainly wanted to mail a list
 * and send to one person instead — a quiet wrong answer that ships. Refusing
 * with the reason is how the developer holding the key finds the campaign
 * API instead.
 */
const LIST_SHAPED = [
  "list",
  "lists",
  "listId",
  "listIds",
  "segment",
  "campaign",
  "campaignId",
] as const;

export function registerTransactional(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  /**
   * On the working side of the licence gate, deliberately: sending is the
   * feature the licence pays for, and the send job already stops on a lapse.
   * Only the public reader-facing pages outlive the licence, and a machine
   * posting receipts is the business, not a reader.
   */
  ctx.app.post(
    "/api/newsletter/transactional",
    moduleOnly,
    async (c: RouteContext) => {
      // A machine credential, because the caller is a machine. The key is
      // looked up by its hash, which also names the organization it belongs
      // to — the same shape as the platform's hashed share tokens.
      const presented =
        c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const denied = () =>
        c.json(
          { error: "send a transactional key in the Authorization header" },
          401,
        );
      if (!presented) return denied();
      const [owner] = await db
        .select({ organizationId: newsletterSettings.organizationId })
        .from(newsletterSettings)
        .where(eq(newsletterSettings.transactionalKeyHash, hashKey(presented)))
        .limit(1);
      if (!owner) return denied();

      const body = (await c.req.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body) return c.json({ error: "send JSON" }, 400);

      const listShaped = LIST_SHAPED.filter((k) => k in body);
      if (listShaped.length > 0) {
        return c.json(
          {
            error: `"${listShaped[0]}" has no place here: transactional mail goes to one person who acted. A send to a list is a campaign, and campaigns check consent.`,
          },
          400,
        );
      }

      const result = await sendTransactional(owner.organizationId, {
        template: asText(body.template, "template"),
        to: asText(body.to, "to"),
        name: asTextOrNothing(body.name, "name"),
        data:
          body.data && typeof body.data === "object"
            ? (body.data as Record<string, unknown>)
            : undefined,
        from: asTextOrNothing(body.from, "from"),
      });
      if ("error" in result) {
        return c.json({ error: result.error }, result.status);
      }
      return c.json({ ok: true });
    },
  );

  /**
   * Making the key. Shown once and stored as a hash, so there is nothing to
   * reveal later and nothing worth stealing from a backup; asking again
   * makes a new one and the old stops working, which is also how a leaked
   * key is put down.
   */
  ctx.app.post(
    "/api/newsletter/transactional-key",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      /*
       * Not for a platform API key. This key is the module's own and answers
       * for itself: one minted by a platform key would outlive that key being
       * revoked and its maker leaving, which is a way back in nobody can see.
       */
      if (isKeyCaller(c)) {
        return c.json({ error: "an API key cannot make this key" }, 403);
      }
      const orgId = activeOrganizationId(c.get("session"));
      await settingsFor(orgId); // the row exists after this
      const key = `nk_${randomBytes(24).toString("base64url")}`;
      await db
        .update(newsletterSettings)
        .set({ transactionalKeyHash: hashKey(key), updatedAt: new Date() })
        .where(eq(newsletterSettings.organizationId, orgId));
      return c.json({
        key,
        note: "shown once — making another replaces this one",
      });
    },
  );
}
