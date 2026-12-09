import { timingSafeEqual } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, isUuid, schema } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { baseCurrency, rateOn } from "@sentrello/db/currency";
import { putAway } from "@sentrello/db/modules";
import { asTextOrNothing, fits } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { secrets } from "@sentrello/module-sdk";
import { clicks, customers, events, settings } from "./schema";
import { fanOut } from "./webhooks";

/**
 * What became of the people who clicked.
 *
 * A click is not a result. A business spending money on a campaign wants to
 * know how many of those people signed up, how many bought, and for how much —
 * and the honest answer requires following one person across time, because
 * somebody clicks a link in March and buys in June.
 *
 * The chain is three links long and each one is deliberate:
 *
 *  1. **The click** hands the destination an id in the address. That is the
 *     only thing that survives the jump into the business's own website.
 *  2. **The lead** is the business telling this instance "that click became
 *     this person". From then on the person is the identity, not the click.
 *  3. **The sale** names the person, and this instance finds the link they
 *     came from. Nothing is guessed and nothing expires.
 *
 * These two routes are called by the business's own back end, not by a
 * browser, and are authenticated by a token this instance issued rather than
 * by a session. A browser calling them could invent a sale.
 */
export function registerConversions(ctx: ModuleContext) {
  /**
   * The key the business's own systems use.
   *
   * Sealed, shown once, and revocable. Kept in the platform's own settings
   * table rather than a new one: it is one string per business.
   */
  ctx.app.post(
    "/api/links/tracking-key",
    requireSession(),
    // The key lets an outside system write conversions in, so issuing it asks
    // settings: update as well.
    requirePermission({ links: ["update"], settings: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const key = `srk_${crypto.randomUUID().replace(/-/g, "")}`;

      await db
        .insert(settings)
        .values({ organizationId: orgId, trackingKey: secrets.seal(key) })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: { trackingKey: secrets.seal(key), updatedAt: new Date() },
        });

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.tracking-key.issued",
        detail: {},
      });

      /**
       * Returned once, here, and never again.
       *
       * A key that can be read back is a key that leaks from a screen left
       * open; a business that loses theirs issues another, which takes a
       * second and is what the button is for.
       */
      return c.json({ trackingKey: key }, 201);
    },
  );

  ctx.app.post("/api/links/track/lead", async (c) => {
    const orgId = await businessFor(c);
    if (!orgId) return c.json({ error: "unauthorized" }, 401);

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const externalId = asText(body.customerId, "customerId")
      .trim()
      .slice(0, 255);
    if (!externalId) {
      return c.json({ error: "which customer, by your own id for them" }, 400);
    }

    /**
     * The click, if it is one of ours.
     *
     * A lead with no click is still recorded — a business tracks every signup
     * and only some of them came from a link — but it is attributed to
     * nothing, which is the honest answer rather than the nearest link.
     */
    const clickId = asText(body.clickId, "clickId").trim() || null;
    const [click] = clickId
      ? await db
          .select()
          .from(clicks)
          .where(
            and(eq(clicks.clickId, clickId), eq(clicks.organizationId, orgId)),
          )
          .limit(1)
      : [];

    const [customer] = await db
      .insert(customers)
      .values({
        organizationId: orgId,
        externalId,
        name: text(body.name, 120, "name"),
        email: text(body.email, 255, "email"),
        clickId: click?.clickId ?? null,
        linkId: click?.linkId ?? null,
        contactId: await ownedContact(orgId, body.contactId),
      })
      .onConflictDoUpdate({
        target: [customers.organizationId, customers.externalId],
        /**
         * The first link they came from keeps them.
         *
         * A person who arrives again through a second campaign has not
         * stopped having been found by the first, and overwriting would hand
         * every returning customer to whichever campaign they clicked most
         * recently — which is how a retargeting ad takes credit for every
         * sale in the business.
         */
        set: {
          name: text(body.name, 120, "name"),
          email: text(body.email, 255, "email"),
        },
      })
      .returning();
    if (!customer) throw new Error("the customer was not written");

    const [made] = await db
      .insert(events)
      .values({
        organizationId: orgId,
        kind: "lead",
        linkId: customer.linkId,
        customerId: customer.id,
        clickId: customer.clickId,
        eventName: text(body.eventName, 120, "eventName") ?? "Signed up",
        externalId: text(body.eventId, 255, "eventId") ?? `lead:${customer.id}`,
        metadata: (body.metadata ?? null) as Record<string, unknown> | null,
      })
      .onConflictDoNothing()
      .returning();

    /**
     * Only when a row was actually made: a retry that found the first row
     * must not tell the business's systems the same person signed up twice.
     * The customer's id is theirs already; nothing here is news to them but
     * the attribution.
     */
    if (made) {
      await fanOut(orgId, "lead", {
        customerId: customer.externalId,
        eventName: made.eventName,
        linkId: made.linkId,
        clickId: made.clickId,
        at: made.at.toISOString(),
      });
    }

    // Nothing returned means this exact event has already been recorded, which
    // is what happens when a caller retries. It is not an error.
    return c.json({ lead: made ?? null, customerId: customer.externalId }, 201);
  });

  ctx.app.post("/api/links/track/sale", async (c) => {
    const orgId = await businessFor(c);
    if (!orgId) return c.json({ error: "unauthorized" }, 401);

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const externalId = asText(body.customerId, "customerId").trim();
    if (!externalId) {
      return c.json({ error: "which customer, by your own id for them" }, 400);
    }

    const amountCents = body.amountCents;
    if (
      typeof amountCents !== "number" ||
      !Number.isInteger(amountCents) ||
      amountCents < 0
    ) {
      // Integer cents, like every other figure in the product. A float here
      // would put fractions of a penny into a revenue report.
      return c.json({ error: "how much, in whole pennies" }, 400);
    }
    // Kept in a 32-bit column: past it is a 400 naming it, not a 500.
    fits(amountCents, "amountCents");

    const [customer] = await db
      .select()
      .from(customers)
      .where(
        and(
          eq(customers.organizationId, orgId),
          eq(customers.externalId, externalId),
        ),
      )
      .limit(1);
    if (!customer) {
      /**
       * A sale for somebody who was never a lead is not attributed.
       *
       * Refused rather than guessed at: this instance has no way to know which
       * link brought a person it has never been told about, and inventing one
       * would put revenue against a campaign that did not earn it.
       */
      return c.json(
        { error: "that customer has not been seen — record the lead first" },
        404,
      );
    }

    const saleId = text(body.eventId, 255, "eventId");
    /*
     * The business's own money when the caller does not say — not the dollar.
     * A shop in London posting a sale through this endpoint without naming a
     * currency had every conversion recorded in dollars, and the revenue a
     * link is credited with is the whole reason anybody reads this table.
     */
    const paidIn = asText(body.currency, "currency", await baseCurrency(orgId))
      .slice(0, 3)
      .toUpperCase();
    const [made] = await db
      .insert(events)
      .values({
        organizationId: orgId,
        kind: "sale",
        // The link that brought them, however long ago. This is the whole
        // point of keeping a customer rather than only a click.
        linkId: customer.linkId,
        customerId: customer.id,
        clickId: customer.clickId,
        eventName: text(body.eventName, 120, "eventName") ?? "Purchase",
        amountCents,
        currency: paidIn,
        /*
         * And what it is worth in the business's own money, at today's rate.
         *
         * Fixed here rather than worked out when somebody opens a report: a
         * rate recorded next March must not restate what a link earned in
         * October, which is the rule every document in this product follows.
         * Null where the business has never priced that currency, and the
         * reports then count it at par — which is what they did for every
         * currency before this column existed.
         */
        rateMicro: await rateOn(orgId, paidIn, new Date()),
        externalId: saleId,
        metadata: (body.metadata ?? null) as Record<string, unknown> | null,
      })
      .onConflictDoNothing()
      .returning();

    // Like the lead: a processor's retry found the first row, and a webhook
    // for it would be the double-count the external id exists to prevent.
    if (made) {
      await fanOut(orgId, "sale", {
        customerId: customer.externalId,
        eventName: made.eventName,
        amountCents: made.amountCents,
        currency: made.currency,
        eventId: made.externalId,
        linkId: made.linkId,
        clickId: made.clickId,
        at: made.at.toISOString(),
      });
    }

    /**
     * A payment processor retries until it gets a 2xx.
     *
     * Without the id on the row, a retry is a second sale and the business's
     * revenue is whatever the network did that afternoon. With it, the second
     * one finds the first — and the answer is still 201, or the processor
     * keeps trying.
     */
    return c.json({ sale: made ?? null, repeated: !made }, 201);
  });

  /**
   * What the business's own site needs to know to send those events.
   *
   * The snippet, with the address of this instance in it. Written out rather
   * than described, because the audience for it is somebody's developer and
   * the commonest reason attribution never gets switched on is that nobody
   * knew what to paste.
   */
  ctx.app.get(
    "/api/links/tracking-snippet",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const base = baseUrl();
      return c.json({
        parameter: "sr_id",
        cookie: "sr_id",
        snippet: snippet(base),
        leadExample: `POST ${base}/api/links/track/lead
Authorization: Bearer <your tracking key>
{ "customerId": "your-user-id", "clickId": "<the sr_id cookie>", "eventName": "Signed up" }`,
        saleExample: `POST ${base}/api/links/track/sale
Authorization: Bearer <your tracking key>
{ "customerId": "your-user-id", "amountCents": 4900, "currency": "USD", "eventId": "invoice-123" }`,
      });
    },
  );
}

/**
 * Which business a tracking call belongs to.
 *
 * The token is the whole credential, so it is compared in constant time
 * against every business's — an instance has one or two, and an early exit on
 * the first mismatched byte would let somebody find a key by timing.
 */
async function businessFor(c: RouteContext): Promise<string | null> {
  const header = c.req.header("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!given) return null;

  const rows = await db.select().from(settings);

  let found: string | null = null;
  for (const row of rows) {
    const sealed = row.trackingKey;
    if (!sealed) continue;
    let expected: string;
    try {
      expected = secrets.open(sealed);
    } catch {
      continue;
    }
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length !== b.length) {
      timingSafeEqual(a, a);
      continue;
    }
    // No early return: every business is checked whatever happens, so the
    // time taken says nothing about which one matched.
    if (timingSafeEqual(a, b)) found = row.organizationId;
  }
  // The key outlives the switch, so the switch is asked: links put away under
  // Modules record no conversion for a machine either.
  if (found && (await putAway(found, "links"))) return null;
  return found;
}

async function ownedContact(
  organizationId: string,
  id: unknown,
): Promise<string | null> {
  if (!id) return null;
  /*
   * Shape-checked before Postgres sees it.
   *
   * The column is a uuid, and Postgres answers a malformed one with an error
   * rather than an empty row — so a caller that sent its own customer id here
   * by mistake did not get an unattributed lead, it got a 404 and lost the
   * signup. The caller is somebody's back end, outside this instance, and the
   * whole reason this function exists is that it may send anything.
   */
  // Text, or a 400 naming it; a string that is not one of ours is still
  // only unattributed, for the reason above.
  const said = asTextOrNothing(id, "contactId");
  if (!said || !isUuid(said)) return null;
  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, said),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  return contact?.id ?? null;
}

function text(value: unknown, max: number, field: string): string | null {
  // Text or a 400 naming it: `String({})` named a customer "[object Object]".
  const out = (asTextOrNothing(value, field) ?? "").trim().slice(0, max);
  return out === "" ? null : out;
}

/**
 * The script a business puts on its own site.
 *
 * Deliberately tiny and deliberately not served from here: a self-hosted
 * product whose argument is that data stays on the customer's machine cannot
 * have every visitor to their website fetch a script from us. They paste it.
 */
function snippet(base: string): string {
  return `<script>
// Keeps the click id from a Sentrello link so a signup or a sale can be
// attributed to it later. First-party, one cookie, no third-party requests.
(function () {
  var id = new URLSearchParams(location.search).get("sr_id");
  if (!id) return;
  var days = 90;
  document.cookie =
    "sr_id=" + encodeURIComponent(id) +
    ";path=/;max-age=" + days * 86400 + ";samesite=lax" +
    (location.protocol === "https:" ? ";secure" : "");
})();
</script>`;
}
