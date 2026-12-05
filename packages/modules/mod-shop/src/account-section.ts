import {
  and,
  db,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  schema,
} from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { ensurePortalToken } from "@sentrello/db/portal";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, SummaryFigure } from "@sentrello/module-sdk";
import { calendarDay } from "@sentrello/module-sdk";
import { linkContact } from "./orders";
import { shopCustomers } from "./schema";
import { shopOrders } from "./schema-sales";

/**
 * The Shop's contribution to a customer's one account page.
 *
 * `customer-accounts.ts` already gives a shop its own password-based login
 * and order history — this does not replace either. It is a summary for
 * whoever reaches the page through some *other* credential (a subscription
 * notice, an invoice link) and happens to have bought from the shop too, with
 * an `href` onward to the one existing page a receipt already points at:
 * `/shop/orders/:token` (`tellTheBuyer` in `orders.ts`).
 */
const SETTLED = new Set(["paid", "fulfilled", "refunded"]);

export function registerShopAccountSection(ctx: ModuleContext): void {
  ctx.registerAccountSection({
    id: "shop-orders",
    label: "Shop",
    icon: "shopping-bag",
    hasAny: async (organizationId, contactId) => {
      const [row] = await db
        .select({ id: shopOrders.id })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, organizationId),
            eq(shopOrders.contactId, contactId),
          ),
        )
        .limit(1);
      return !!row;
    },
    load: async (organizationId, contactId) => {
      const rows = await db
        .select({
          status: shopOrders.status,
          totalCents: shopOrders.totalCents,
          currency: shopOrders.currency,
          placedAt: shopOrders.placedAt,
        })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, organizationId),
            eq(shopOrders.contactId, contactId),
          ),
        );

      const settled = rows.filter((r) => SETTLED.has(r.status));
      const figures: SummaryFigure[] = [
        { label: "Orders", value: rows.length, kind: "count" },
      ];
      /*
       * One figure per currency. Added up across them and labelled with the
       * first order's, a customer with a dollar order and a euro one read
       * the sum of the two as dollars.
       */
      const spent = new Map<string, number>();
      for (const r of settled) {
        spent.set(r.currency, (spent.get(r.currency) ?? 0) + r.totalCents);
      }
      for (const [currency, cents] of spent) {
        figures.push({
          label: spent.size > 1 ? `Total spent in ${currency}` : "Total spent",
          value: cents,
          kind: "money",
          currency,
        });
      }

      /*
       * When, not just how many.
       *
       * "Orders: 3" is a fact about a customer the business already knows; the
       * customer is asking something else — did that go through, and how long
       * ago. Asked for by James on 21 September, looking at his own demo.
       */
      const dates = rows
        .map((r) => r.placedAt)
        .filter((at): at is Date => at instanceof Date)
        .sort((a, b) => a.getTime() - b.getTime());
      /*
       * The business's own zone, not the server's.
       *
       * An order placed at six in the evening in Denver is stored at
       * midnight UTC the next day. Printed in whatever the machine is set
       * to, the customer reads a date that does not match the receipt in
       * their inbox — and the shop owner reads one that does not match the
       * day they remember packing it.
       */
      const zone = (await timezoneFor(organizationId)) ?? "UTC";
      const day = (at: Date) =>
        calendarDay(at, "en-US", {
          day: "numeric",
          month: "short",
          year: "numeric",
          timeZone: zone,
        });
      const last = dates.at(-1);
      if (last)
        figures.push({ label: "Last order", value: day(last), kind: "text" });
      // The first one only when it is a different day, or it reads as a stutter.
      const first = dates[0];
      if (first && last && day(first) !== day(last)) {
        figures.push({ label: "First order", value: day(first), kind: "text" });
      }
      return figures;
    },
    href: async (organizationId, contactId) => {
      const [latest] = await db
        .select({ token: shopOrders.token })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, organizationId),
            eq(shopOrders.contactId, contactId),
          ),
        )
        .orderBy(desc(shopOrders.placedAt))
        .limit(1);
      const base = configuredBaseUrl();
      if (!latest || !base) return null;
      return `${base}/shop/orders/${latest.token}`;
    },
  });
}

/**
 * Existing data, brought up to date once.
 *
 * `linkContact` has always run on every order that reaches "paid" — but only
 * from the moment that code shipped, and only to set `contactId`, never a
 * portal token, because there was nowhere to reach with one yet. A shop with
 * a year of history has settled orders that either predate that write path
 * or were linked before this page existed. Both are caught up here so a
 * customer's history shows up the first time they land on the account page,
 * not the next time they buy.
 *
 * Idempotent and safe to run on every boot: after the first pass, both
 * queries below match nothing.
 */
export async function backfillShopAccountLinks(): Promise<{
  linked: number;
  tokened: number;
}> {
  const orphans = await db
    .select()
    .from(shopOrders)
    .where(and(isNull(shopOrders.contactId), isNotNull(shopOrders.email)));

  let linked = 0;
  for (const order of orphans) {
    if (!SETTLED.has(order.status)) continue;
    const contactId = await linkContact(order);
    if (!contactId) continue;
    await db
      .update(shopOrders)
      .set({ contactId })
      .where(eq(shopOrders.id, order.id));
    linked++;
  }

  const [fromOrders, fromCustomers] = await Promise.all([
    db
      .selectDistinct({ contactId: shopOrders.contactId })
      .from(shopOrders)
      .where(isNotNull(shopOrders.contactId)),
    db
      .selectDistinct({ contactId: shopCustomers.contactId })
      .from(shopCustomers)
      .where(isNotNull(shopCustomers.contactId)),
  ]);
  const contactIds = [
    ...new Set(
      [...fromOrders, ...fromCustomers]
        .map((r) => r.contactId)
        .filter((id): id is string => !!id),
    ),
  ];
  if (contactIds.length === 0) return { linked, tokened: 0 };

  const contacts = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        inArray(schema.contacts.id, contactIds),
        isNull(schema.contacts.portalToken),
      ),
    );
  for (const contact of contacts) {
    await ensurePortalToken(contact);
  }
  return { linked, tokened: contacts.length };
}
