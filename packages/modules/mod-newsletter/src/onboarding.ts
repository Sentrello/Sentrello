import { and, db, eq, ne } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { campaigns, lists, newsletterSettings } from "./schema";

/**
 * In its own file, like the Shop's and Booking's — `test/screens.test.ts`
 * reads `index.ts` as text and takes an `id`/`label` pair for a nav entry.
 */
export function registerNewsletterOnboarding(ctx: ModuleContext): void {
  /**
   * What has to be true before a campaign can legally go out.
   *
   * Two of these three are the law rather than housekeeping. A bulk message
   * with no postal address and no working reply path is a CAN-SPAM violation
   * in the US and fails the equivalent test in the UK and the EU — and it is
   * the kind of thing nobody discovers until a complaint arrives, because
   * every screen works and the mail sends.
   */
  ctx.registerOnboarding({
    id: "newsletter",
    label: "Sending a newsletter",
    icon: "at-sign",
    requires: { newsletter: ["create"] },
    steps: [
      {
        id: "from-address",
        label: "Say who the newsletter comes from",
        detail:
          "A name and an address your readers will recognize. It is what appears in their inbox and what a reply reaches.",
        opens: "newsletter-settings-general",
        done: async (orgId) => {
          const [row] = await db
            .select({
              fromName: newsletterSettings.fromName,
              fromEmail: newsletterSettings.fromEmail,
            })
            .from(newsletterSettings)
            .where(eq(newsletterSettings.organizationId, orgId))
            .limit(1);
          return Boolean(row?.fromName?.trim() && row?.fromEmail?.trim());
        },
      },
      {
        id: "postal-address",
        label: "Put your postal address in the footer",
        detail:
          "Required on bulk email in every market Sentrello sells into. Without it a campaign that sends perfectly is still unlawful.",
        opens: "newsletter-settings-general",
        done: async (orgId) => {
          const [row] = await db
            .select({ address: newsletterSettings.businessAddress })
            .from(newsletterSettings)
            .where(eq(newsletterSettings.organizationId, orgId))
            .limit(1);
          return Boolean(row?.address?.trim());
        },
      },
      {
        id: "first-list",
        label: "Make a list for people to join",
        detail:
          "A list carries its own signup form and its own unsubscribe. One list is enough to start; segments come later.",
        opens: "newsletter-lists",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: lists.id })
            .from(lists)
            .where(eq(lists.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-campaign",
        label: "Send something",
        detail:
          "A campaign that has left the drafts folder. Until one has, nothing here has been tested against a real inbox.",
        opens: "newsletter-campaigns",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: campaigns.id })
            .from(campaigns)
            .where(
              and(
                eq(campaigns.organizationId, orgId),
                // A draft is not a send. This is the only step here that a
                // business can satisfy by accident, and counting drafts is
                // how it would.
                ne(campaigns.status, "draft"),
              ),
            )
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
