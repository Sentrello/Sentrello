import { and, db, desc, eq, ne } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { campaignMessages, lists, subscribers, subscriptions } from "./schema";

/**
 * What this business sends you, on the customer's own account page.
 *
 * Every other module on that page is something the customer bought. This one
 * is the only thing the business does *to* them without being asked, which
 * makes it the section most worth having there: somebody who wants less email
 * should not have to find an old campaign and scroll to its footer.
 *
 * The link goes to the preference page the unsubscribe footer already uses —
 * every list with a checkbox, keep what you want — rather than a second
 * screen that would have to agree with it.
 *
 * **Presence, and what it discloses.** The section appears only for a contact
 * the newsletter already knows: a subscriber row with their id on it. A
 * customer who has never been added sees no Newsletter section at all, which
 * is the contract every section here follows — an empty one would tell them
 * the business runs a mailing list they are not on, and tell anyone reading
 * over their shoulder the same.
 *
 * Somebody who has unsubscribed from everything still sees it, deliberately:
 * they already know they were on the list, and the page behind it is how they
 * come back.
 */

/** The subscriber row for this contact, or null. */
async function subscriberFor(organizationId: string, contactId: string) {
  const [row] = await db
    .select({
      id: subscribers.id,
      token: subscribers.token,
      status: subscribers.status,
    })
    .from(subscribers)
    .where(
      and(
        eq(subscribers.organizationId, organizationId),
        eq(subscribers.contactId, contactId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export function registerNewsletterAccountSection(ctx: ModuleContext): void {
  ctx.registerAccountSection({
    id: "newsletter",
    label: "Email from us",
    icon: "mail",
    hasAny: async (organizationId, contactId) =>
      (await subscriberFor(organizationId, contactId)) !== null,
    load: async (organizationId, contactId) => {
      const subscriber = await subscriberFor(organizationId, contactId);
      if (!subscriber) return [];

      const rows = await db
        .select({ status: subscriptions.status, name: lists.name })
        .from(subscriptions)
        .innerJoin(lists, eq(lists.id, subscriptions.listId))
        .where(
          and(
            eq(subscriptions.organizationId, organizationId),
            eq(subscriptions.subscriberId, subscriber.id),
          ),
        );

      const on = rows.filter((r) => r.status !== "unsubscribed");
      const figures: SummaryFigure[] = [
        { label: "Lists you are on", value: on.length, kind: "count" },
      ];

      /*
       * One list named rather than a number alone, when there is exactly one.
       * "Lists you are on: 1" is a fact; "The Wash Club letter" is the thing
       * the person actually wants to know they are getting.
       */
      if (on.length === 1 && on[0]) {
        figures.push({ label: "Which", value: on[0].name, kind: "text" });
      }

      // When the last one arrived, which answers "did I miss something" and
      // "is this business still writing to me" in the same line.
      const [last] = await db
        .select({ sentAt: campaignMessages.sentAt })
        .from(campaignMessages)
        .where(
          and(
            eq(campaignMessages.organizationId, organizationId),
            eq(campaignMessages.subscriberId, subscriber.id),
            ne(campaignMessages.status, "pending"),
          ),
        )
        .orderBy(desc(campaignMessages.sentAt))
        .limit(1);
      if (last?.sentAt) {
        figures.push({
          label: "Last email",
          value: last.sentAt.toISOString().slice(0, 10),
          kind: "text",
        });
      }

      /*
       * A blocklisted subscriber is one the business stopped writing to after
       * a hard bounce or a complaint, and they are the one person who cannot
       * work that out from an empty inbox. Said plainly, because the fix —
       * a working address — is theirs to give.
       */
      if (subscriber.status === "blocklisted") {
        figures.push({
          label: "Delivery",
          value: "Paused — mail to you bounced",
          kind: "text",
          tone: "bad",
        });
      }
      return figures;
    },
    href: async (organizationId, contactId) => {
      const base = configuredBaseUrl();
      if (!base) return null;
      const subscriber = await subscriberFor(organizationId, contactId);
      return subscriber
        ? `${base}/newsletter/unsubscribe/${subscriber.token}`
        : null;
    },
  });
}
