import { db, eq } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import { clicks, settings, webhookDeliveries } from "./schema";

/**
 * What this module keeps, and what is left of it afterwards.
 *
 * Two tables here only ever grow, and one of them grows per *visit*. A
 * business that puts a short link on a printed menu writes a row every time
 * somebody scans it, for ever, on a box under a desk with nobody watching the
 * disk. That is not an incident this year; it is an incident in two years, and
 * the answer we would have had — log in and delete some rows — is not an
 * answer to give somebody with no IT department.
 *
 * **The policy is here; the mechanism is the platform's.** Batching, the
 * wall-clock budget, the loop over every organisation, the isolation, the
 * backlog count and the nightly job are `ctx.registerRetention`. The address
 * clearing below used to be a hand-written sweep in `privacy.ts` that read
 * every settings row and issued one unbounded `update` per business; it is the
 * `emptyAfterDays` half of a policy now — the same promise kept in
 * five-hundred-row batches and, unlike the sweep it replaces, also kept for a
 * business that has never opened the settings screen.
 */

/**
 * How long the click log itself is kept: two years.
 *
 * The clicks are the business's own traffic figures and deleting one rewrites
 * last month's report, so the window is long enough that nobody is comparing
 * against it — two years covers "the same week last year", which is the
 * furthest back anybody actually looks — and short enough that a link on a
 * poster cannot fill a disk over the life of the machine.
 *
 * Not a setting. A business that wants a different number can have one when
 * somebody asks for it; a number on a screen nobody has asked for is a screen
 * to maintain and a migration to write for a default that was already right.
 */
export const CLICK_DAYS = 730;

/** What an organisation keeps addresses for when it has never said. */
export const ADDRESS_DAYS = 30;

/**
 * Clicks, and the address on them.
 *
 * Two horizons because there are two questions. "Did four hundred of these
 * come from one machine" is asked about traffic being paid for now and wants
 * the address; the address is also the only thing in this table that names
 * anybody, so the window for it is the one the business set on its own privacy
 * screen. "How did the spring campaign do" is asked a year later and wants a
 * count — the row, with nothing left on it that identifies a visitor.
 *
 * `at` is never null: a click is written about something that has already
 * happened, so every row is eligible once it is old enough.
 */
export const CLICK_LOG: RetentionPolicy<typeof clicks> = {
  id: "links-clicks",
  label: "Link clicks",
  table: clicks,
  clock: clicks.at,
  payloads: [clicks.visitorIp],
  window: async (organizationId) => {
    const [row] = await db
      .select({ days: settings.addressRetentionDays })
      .from(settings)
      .where(eq(settings.organizationId, organizationId))
      .limit(1);
    return {
      emptyAfterDays: row?.days ?? ADDRESS_DAYS,
      removeAfterDays: CLICK_DAYS,
    };
  },
};

/**
 * The webhook queue, which is a queue and not a record.
 *
 * One row per click per endpoint, with the whole event copied into it. What a
 * delivery carries is a copy of a click row sitting in the same database, so
 * the payload is the heavy half and it is stale the moment it is sent: it
 * comes out at a week, by which time nobody is debugging that delivery. The
 * row stands for ninety days, which is long enough to see that an endpoint has
 * been failing since August.
 *
 * `createdAt` rather than `deliveredAt`, with the pending rows spared. A
 * delivery not yet made is live state the sender is still working through,
 * whatever its age — but `deliveredAt` is also null on an *abandoned* one, and
 * clocking on it would have meant the deliveries that failed were the ones
 * kept for ever.
 */
export const WEBHOOK_DELIVERIES: RetentionPolicy<typeof webhookDeliveries> = {
  id: "links-webhook-deliveries",
  label: "Webhook deliveries",
  table: webhookDeliveries,
  clock: webhookDeliveries.createdAt,
  keep: eq(webhookDeliveries.status, "pending"),
  payloads: [webhookDeliveries.payload],
  window: () => ({ emptyAfterDays: 7, removeAfterDays: 90 }),
};

export function registerLinksRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(CLICK_LOG);
  ctx.registerRetention?.(WEBHOOK_DELIVERIES);
}
