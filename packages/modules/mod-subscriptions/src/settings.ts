import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, eq } from "@sentrello/db";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { PRORATION_DEFAULT } from "./proration";
import { subscriptionSettings } from "./schema";

/**
 * Whether this business allows a subscription to be paused.
 *
 * Asked in both places a pause can happen — the business's own screen and the
 * subscriber's portal link — because two doors onto one act have to agree,
 * and the portal is the one a business never watches.
 *
 * Off when nobody has said: a paused subscriber pays nothing and keeps
 * everything the subscription carries, a discount for staying subscribed
 * included.
 */
export async function pausingAllowed(organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ allowPause: subscriptionSettings.allowPause })
    .from(subscriptionSettings)
    .where(eq(subscriptionSettings.organizationId, organizationId))
    .limit(1);
  return row?.allowPause === true;
}

/**
 * The module's own settings, which are not Stripe's.
 *
 * Worth saying plainly because it is the first question anybody asks: the
 * card details, the payment methods and the receipts are Stripe's. What
 * belongs to the business and lives here is how it wants to behave — whether
 * a subscription may be paused, what a mid-cycle change does to the bill, and
 * how long it chases a failed payment before giving up. The last two have
 * their own endpoints, beside the code that acts on them.
 */
export function registerSubscriptionSettings(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  ctx.app.get(
    "/api/subscriptions/settings",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({ allowPause: await pausingAllowed(orgId) });
    },
  );

  ctx.app.put(
    "/api/subscriptions/settings",
    requireSession(),
    requirePermission({ subscriptions: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        allowPause?: unknown;
      };
      if (typeof body.allowPause !== "boolean") {
        return c.json({ error: "allowPause is true or false" }, 400);
      }
      /*
       * Upserted rather than updated: the row is created by whichever
       * setting is saved first, and a business that has never opened the
       * proration screen has no row at all.
       *
       * `prorationPolicy` is only supplied on insert — naming it in the
       * update set would reset a policy somebody chose every time pausing
       * was toggled.
       */
      const [row] = await db
        .insert(subscriptionSettings)
        .values({
          organizationId: orgId,
          prorationPolicy: PRORATION_DEFAULT,
          allowPause: body.allowPause,
        })
        .onConflictDoUpdate({
          target: subscriptionSettings.organizationId,
          set: { allowPause: body.allowPause },
        })
        .returning();
      return c.json({ allowPause: row?.allowPause === true });
    },
  );
}
