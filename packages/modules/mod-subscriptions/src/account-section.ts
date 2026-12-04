import { and, db, eq, schema } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";

/**
 * The Subscriptions module's contribution to a customer's one account page.
 *
 * `recurringProfiles.contactId` is `notNull` — a subscription cannot exist
 * without a contact, unlike a shop order or a booking — so there is no
 * write-path gap to close here. The `href` reuses the portal token the
 * customer is already viewing this very page with: `contactByPortalToken`
 * resolved it to reach `/account/:token` in the first place, so the same
 * token opens `subscriber-portal.ts`'s own page.
 */
/** This contact's portal token, or null — never minted here. */
async function portalTokenFor(
  organizationId: string,
  contactId: string,
): Promise<string | null> {
  const [contact] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  return contact?.portalToken ?? null;
}

/**
 * The one account page across every module, for a contact who already has a
 * token. `recurringProfiles.contactId` is `notNull`, so a subscription's own
 * contact always exists — but it may not have a token yet if nothing has
 * minted one, in which case this shows nothing rather than a broken link.
 */
export async function accountUrlFor(
  organizationId: string,
  contactId: string | null,
): Promise<string | null> {
  if (!contactId) return null;
  const base = configuredBaseUrl();
  if (!base) return null;
  const token = await portalTokenFor(organizationId, contactId);
  return token ? `${base}/account/${token}` : null;
}

export function registerSubscriptionsAccountSection(ctx: ModuleContext): void {
  ctx.registerAccountSection({
    id: "subscriptions",
    label: "Subscriptions",
    icon: "refresh-cw",
    hasAny: async (organizationId, contactId) => {
      const [row] = await db
        .select({ id: schema.recurringProfiles.id })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, organizationId),
            eq(schema.recurringProfiles.contactId, contactId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      return !!row;
    },
    load: async (organizationId, contactId) => {
      const rows = await db
        .select({ status: schema.recurringProfiles.status })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, organizationId),
            eq(schema.recurringProfiles.contactId, contactId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        );

      const active = rows.filter(
        (r) => r.status === "active" || r.status === "trialing",
      ).length;
      const figures: SummaryFigure[] = [
        { label: "Plans", value: rows.length, kind: "count" },
      ];
      if (active > 0) {
        figures.push({ label: "Active", value: active, kind: "count" });
      }
      return figures;
    },
    href: async (organizationId, contactId) => {
      const base = configuredBaseUrl();
      if (!base) return null;
      const token = await portalTokenFor(organizationId, contactId);
      return token ? `${base}/portal/${token}/subscriptions` : null;
    },
  });
}
