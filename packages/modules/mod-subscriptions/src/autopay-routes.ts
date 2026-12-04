import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, schema } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { activePaymentAccount } from "@sentrello/db/payments";
import { contactByPortalToken, ensurePortalToken } from "@sentrello/db/portal";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { callerKey, secrets } from "@sentrello/module-sdk";
import { stripeCall } from "./autopay";
import { cardRequestEmail } from "./dunning-mail";
import type { ModuleOnly } from "./helpers";
import { cardsOnFile } from "./schema";

/**
 * The doors of automatic collection: how a card gets on file, and off again.
 *
 * The card itself never comes anywhere near this software. The customer
 * follows their portal link to the processor's hosted save-a-card page and
 * types the card into the processor's own form — the same arrangement as
 * paying an invoice, and the reason the PCI obligation stays where it is.
 * What lands here afterwards is two opaque references and enough of a
 * description ("visa ending 4242") for the screens.
 *
 * The two `/portal` routes are deliberately not entitlement-gated, unlike
 * everything else this module registers. They are the business's customers'
 * surface, reached from links in emails already sent, and a licence lapse
 * must not turn a customer's "save my card" link into a 404 — the same rule
 * that keeps the storefront and the booking page serving. A card saved
 * during a lapse simply waits: the sweep that would charge it is the paid
 * feature, and it checks the licence every run.
 */
export function registerAutopay(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Whether this business can collect automatically at all — the screens
   * lead with this, because every other control on the tab is noise until a
   * processor that can charge a saved card is connected.
   */
  ctx.app.get(
    "/api/subscriptions/autopay",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const account = await activePaymentAccount(orgId);
      const configured =
        account?.provider === "stripe" && Boolean(account.secretKey);
      return c.json({
        processor: {
          configured,
          provider: account?.provider ?? null,
          mode: account?.mode ?? null,
        },
      });
    },
  );

  /**
   * Ask this subscriber to put a card on file.
   *
   * Emails the customer a link to the processor's save-a-card page, and
   * returns the same link either way — an instance with no mail configured
   * can still copy it into a conversation already happening.
   */
  ctx.app.post(
    "/api/subscriptions/:id/request-card",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [profile] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);

      const [contact] = await db
        .select()
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.id, profile.contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!contact) return c.json({ error: "that customer is gone" }, 404);
      if (!contact.email) {
        return c.json(
          { error: "this customer has no email address to send the link to" },
          400,
        );
      }

      const base = configuredBaseUrl() ?? "";
      if (!base) {
        return c.json(
          { error: "the instance has no base URL to build the link on" },
          409,
        );
      }
      const token = await ensurePortalToken(contact);
      const url = `${base}/portal/${token}/autopay`;

      const [org] = await db
        .select({ name: schema.organizations.name })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, orgId))
        .limit(1);

      let emailed = false;
      if (mailConfigured()) {
        try {
          await emailAdapter().send({
            to: contact.email,
            ...cardRequestEmail({
              businessName: org?.name ?? "Us",
              planName: profile.name ?? "Subscription",
              setupUrl: url,
            }),
          });
          emailed = true;
        } catch {
          // The link still comes back; the screen says nothing went out.
        }
      }
      return c.json({ url, emailed });
    },
  );

  /**
   * Take this subscriber's card off file — every mode, at once.
   *
   * The consent travels as a whole: a customer who asks for their card to be
   * removed has withdrawn it, not withdrawn it from the sandbox. The vaulted
   * method stays at the processor (it belongs to the business's account
   * there); what is deleted is this software's licence to charge it, which
   * is the thing the customer asked about.
   */
  ctx.app.delete(
    "/api/subscriptions/:id/card",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [profile] = await db
        .select({ contactId: schema.recurringProfiles.contactId })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!profile) return c.json({ error: "not found" }, 404);

      const gone = await db
        .delete(cardsOnFile)
        .where(
          and(
            eq(cardsOnFile.organizationId, orgId),
            eq(cardsOnFile.contactId, profile.contactId),
          ),
        )
        .returning({ id: cardsOnFile.id });
      return c.json({ removed: gone.length });
    },
  );

  // -------------------------------------------------------------------------
  // The customer's side: the portal link that saves a card
  // -------------------------------------------------------------------------

  /**
   * Off to the processor's save-a-card page.
   *
   * The portal token is the whole credential, exactly as it is for paying an
   * invoice: 24 bytes from the platform's own minting, matched in constant
   * time, and scoped to one contact of one business. A missing processor
   * sends the customer back to their portal page rather than to an error —
   * they followed a link in good faith and there is nothing for them to fix.
   */
  ctx.app.get("/portal/:token/autopay", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const contact = await contactByPortalToken(token, callerKey(c));
    if (!contact) return c.notFound();

    const account = await activePaymentAccount(contact.organizationId);
    if (!account?.secretKey || account.provider !== "stripe") {
      return c.redirect(`/portal/${token}`, 303);
    }
    const key = secrets.open(account.secretKey);
    // The configured address, never the Host this request named: the
    // processor sends the customer back to it once their card is saved.
    const base = configuredBaseUrl();
    if (!base) return c.redirect(`/portal/${token}`, 303);

    /*
     * Reuse the processor customer a previous card created, so replacing a
     * card does not scatter one person across several customer objects.
     *
     * Org-scoped from the contact the token resolved to. This is the one
     * card lookup in the module that ran on `contactId` and `mode` alone —
     * the staff-side routes all carried the organization — and what it hands
     * back is the processor customer a card is about to be vaulted against.
     * Nothing was known to leak, because a contact id belongs to exactly one
     * organization; a query that is right only because of a fact held in
     * another table is the one to fix before it is copied.
     */
    const [existing] = await db
      .select({ customerRef: cardsOnFile.customerRef })
      .from(cardsOnFile)
      .where(
        and(
          eq(cardsOnFile.organizationId, contact.organizationId),
          eq(cardsOnFile.contactId, contact.id),
          eq(cardsOnFile.mode, account.mode),
        ),
      )
      .limit(1);
    let customerRef = existing?.customerRef;
    if (!customerRef) {
      const made = await stripeCall(key, "/customers", {
        method: "POST",
        body: new URLSearchParams({
          ...(contact.email ? { email: contact.email } : {}),
          name: contact.name,
          "metadata[contact_id]": contact.id,
        }),
      });
      if (!made.ok) return c.redirect(`/portal/${token}`, 303);
      customerRef = made.body.id as string;
    }

    const session = await stripeCall(key, "/checkout/sessions", {
      method: "POST",
      body: new URLSearchParams({
        mode: "setup",
        customer: customerRef,
        // The literal placeholder: the processor substitutes the session id
        // when it sends the customer back.
        success_url: `${base}/portal/${token}/autopay/done?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/portal/${token}`,
        // Read back on return, so a session id pasted from elsewhere cannot
        // bind somebody else's card to this contact.
        "metadata[contact_id]": contact.id,
      }),
    });
    if (!session.ok) return c.redirect(`/portal/${token}`, 303);
    return c.redirect(session.body.url as string, 303);
  });

  /**
   * Back from the processor with a card saved — or not.
   *
   * Nothing in the query string is believed. The session is fetched from the
   * processor over an authenticated call, must be a completed setup session,
   * and must carry this contact's own id in the metadata written when it was
   * created. Only then is the card recorded, with the completion of the
   * processor's page standing as the customer's consent, timestamped.
   * Re-running the same return link is an upsert of the same facts.
   */
  ctx.app.get("/portal/:token/autopay/done", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const contact = await contactByPortalToken(token, callerKey(c));
    if (!contact) return c.notFound();
    const back = () => c.redirect(`/portal/${token}`, 303);

    const sessionId = c.req.query("session_id") ?? "";
    if (!sessionId.startsWith("cs_")) return back();
    const account = await activePaymentAccount(contact.organizationId);
    if (!account?.secretKey || account.provider !== "stripe") return back();
    const key = secrets.open(account.secretKey);

    const res = await stripeCall(
      key,
      // Encoded: the id is the query string's, and a `/` or `?` in it would
      // ask the processor something else under the business's own key.
      `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=setup_intent`,
    );
    if (!res.ok) return back();
    const session = res.body;
    const intent = session.setup_intent as
      | { status?: string; payment_method?: string; customer?: string }
      | undefined;
    const meta = (session.metadata ?? {}) as Record<string, string>;
    if (
      session.mode !== "setup" ||
      session.status !== "complete" ||
      meta.contact_id !== contact.id ||
      intent?.status !== "succeeded" ||
      typeof intent.payment_method !== "string"
    ) {
      return back();
    }
    const customerRef =
      (typeof session.customer === "string" ? session.customer : null) ??
      intent.customer ??
      "";
    if (!customerRef) return back();

    // The description for the screens; the card works without it.
    let details: {
      brand?: string;
      last4?: string;
      exp_month?: number;
      exp_year?: number;
    } = {};
    const method = await stripeCall(
      key,
      `/payment_methods/${encodeURIComponent(intent.payment_method)}`,
    );
    if (method.ok) {
      details = (method.body.card ?? {}) as typeof details;
    }

    await db
      .insert(cardsOnFile)
      .values({
        organizationId: contact.organizationId,
        contactId: contact.id,
        provider: "stripe",
        mode: account.mode,
        customerRef,
        methodRef: intent.payment_method,
        brand: details.brand ?? null,
        last4: details.last4 ?? null,
        expMonth: details.exp_month ?? null,
        expYear: details.exp_year ?? null,
        consentedAt: new Date(),
      })
      // One card per contact per mode: saving again replaces it.
      .onConflictDoUpdate({
        target: [cardsOnFile.contactId, cardsOnFile.mode],
        set: {
          customerRef,
          methodRef: intent.payment_method,
          brand: details.brand ?? null,
          last4: details.last4 ?? null,
          expMonth: details.exp_month ?? null,
          expYear: details.exp_year ?? null,
          consentedAt: new Date(),
        },
      });
    return back();
  });
}
