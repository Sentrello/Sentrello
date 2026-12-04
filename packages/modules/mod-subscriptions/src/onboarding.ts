import { and, db, eq, schema } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { cardsOnFile } from "./schema";

/**
 * In its own file, for the same reason the Shop's is.
 *
 * `test/screens.test.ts` reads `index.ts` as text and takes every
 * `id: "…", label: "…"` pair for a nav entry needing a screen. An onboarding
 * step is written that way and is not a page.
 */
export function registerSubscriptionsOnboarding(ctx: ModuleContext): void {
  /**
   * The two things that turn recurring invoices into money arriving.
   *
   * A subscription that renews and then waits for somebody to click a
   * payment link is a subscription that is chased every month; one with a
   * card on file is a business that wakes to a settled invoice. The second
   * step is the whole difference between this module and what the platform
   * already does without it, and it is the one nobody finds on their own
   * because it is the customer who saves the card, not the business.
   */
  ctx.registerOnboarding({
    id: "subscriptions",
    label: "Billing that repeats",
    icon: "refresh-cw",
    requires: { subscriptions: ["manage"] },
    steps: [
      {
        id: "first-subscription",
        label: "Put a customer on a subscription",
        detail:
          "What they pay, how often, and from when. The invoice is raised on the day without anybody remembering it.",
        opens: "subscriptions",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: schema.recurringProfiles.id })
            .from(schema.recurringProfiles)
            .where(
              and(
                eq(schema.recurringProfiles.organizationId, orgId),
                eq(schema.recurringProfiles.kind, "subscription"),
              ),
            )
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "first-card-on-file",
        label: "Get one customer paying automatically",
        detail:
          "Send them the portal link and let them save a card. Until somebody does, every renewal is still a payment link and a reminder — which is what the platform does without this module.",
        opens: "subscriptions",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: cardsOnFile.id })
            .from(cardsOnFile)
            .where(eq(cardsOnFile.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
    ],
  });
}
