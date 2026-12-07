import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, at, db, eq, gte, ilike, or, sql } from "@sentrello/db";
import { momentAt, partsIn, timezoneFor } from "@sentrello/db/timezone";
import type {
  ModuleContext,
  SearchHit,
  SummaryFigure,
} from "@sentrello/module-sdk";
import { scoreFor } from "@sentrello/module-sdk";
import { asTotal } from "./helpers";
import { activeAccount } from "./payments";
import { shopProducts, shopVariants } from "./schema";
import { shopOrderLines, shopOrders } from "./schema-sales";

/**
 * Sales in the business's own money, not several currencies added together.
 *
 * Each order carries the rate it was placed at, the way an invoice carries the
 * rate it was raised at, so a rate recorded next March cannot restate what a
 * month took. No rate means the business has never priced that currency and it
 * counts at par — which is what every figure here did before the column, so a
 * single-currency shop's chart does not move by a penny.
 */
/**
 * What an order took, which is not always what its goods came to.
 *
 * A till sale with money taken off records the goods at their price and the
 * discount beside them, so `totalCents` said 25.86 on a sale that took 23.27 —
 * and every figure summing it counted the discount as takings. `paidCents` is
 * what arrived; nought means nothing has recorded it, and then the total is
 * the answer, as it is for every order paid in full. The same rule the refund
 * path reads.
 *
 * Less what has been handed back. A partly refunded order stays `paid`, so
 * that it is not taken out of the takings while most of its money is still
 * the business's — and it was then counted as though none of it had gone.
 */
export const TAKEN_CENTS = sql<number>`(coalesce(nullif(${shopOrders.paidCents}, 0), ${shopOrders.totalCents}) - ${shopOrders.refundedCents})`;

/** One order's takings in the business's own money, at the order's rate. */
export const TAKEN_IN_BASE = sql<number>`round(${TAKEN_CENTS}::numeric * coalesce(${shopOrders.rateMicro}, 1000000) / 1000000)`;

const SOLD_IN_BASE = sql<number>`coalesce(sum(${TAKEN_IN_BASE}), 0)::bigint`;

/** One order line's goods in the business's own money, at its order's rate. */
const LINE_IN_BASE = sql<number>`round((${shopOrderLines.quantity} * ${shopOrderLines.unitPriceCents})::numeric * coalesce(${shopOrders.rateMicro}, 1000000) / 1000000)`;

/**
 * The moment a month began where the business is, `back` months before the
 * one it is in now. `momentAt` takes a month of nought or less and rolls it
 * into the year before, the way `Date.UTC` does.
 */
function monthBegan(now: Date, zone: string | null, back = 0) {
  const here = partsIn(now, zone);
  return momentAt(
    { year: here.year, month: here.month - back, day: 1, hours: 0, minutes: 0 },
    zone,
  );
}

/**
 * What the Shop has to say about itself.
 *
 * Four figures, chosen the way Invoicing's were: the ones somebody asks about
 * without being prompted. Sales this month, orders waiting to go out, orders
 * not yet paid, and how many products are actually on sale — the last because
 * a shop with forty products and three published is a shop nobody can buy
 * from, and nothing else says so.
 *
 * Test orders are left out of every figure. A sandbox sale in this month's
 * takings is a number somebody will read to their accountant.
 */
export async function shopFigures(
  organizationId: string,
): Promise<SummaryFigure[]> {
  const now = new Date();
  /*
   * The month the business is in, begun where the business is.
   *
   * This was the server's own month, then a UTC month so that it agreed with
   * the panels beside it. Those panels have since moved to the business's own
   * month — Invoicing's card asks which month it is where the business keeps
   * its books — and a UTC month here put this card back out of step with them.
   * A shop in Auckland had the first thirteen hours of its month counted as the
   * month before's, and a shop in Denver had last month's final evening counted
   * as this one's. `placedAt` is an instant, so the bound is the moment the 1st
   * began there, not a midnight-UTC day.
   */
  const began = monthBegan(now, await timezoneFor(organizationId));
  const live = and(
    eq(shopOrders.organizationId, organizationId),
    eq(shopOrders.testMode, false),
    eq(shopOrders.rehearsal, false),
  );

  const [row] = await db
    .select({
      // The month's takings, in the business's own money for the reason
      // `SOLD_IN_BASE` gives. Two figures answering one question must not
      // disagree because only one of them was converted.
      soldCents: sql<number>`coalesce(sum(
        case when ${shopOrders.placedAt} >= ${at(began)}
          and ${shopOrders.status} in ('paid', 'fulfilled')
          then ${TAKEN_IN_BASE}
          else 0 end
      ), 0)::bigint`.mapWith(asTotal),
      toSend: sql<number>`count(*) filter (
        where ${shopOrders.status} = 'paid'
          and ${shopOrders.fulfillmentStatus} <> 'fulfilled'
      )::int`,
      unpaid: sql<number>`count(*) filter (
        where ${shopOrders.status} = 'pending'
      )::int`,
    })
    .from(shopOrders)
    .where(live);

  const [stock] = await db
    .select({
      published: sql<number>`count(*) filter (
        where ${shopProducts.status} = 'published'
      )::int`,
    })
    .from(shopProducts)
    .where(eq(shopProducts.organizationId, organizationId));

  return [
    { label: "Sold this month", value: row?.soldCents ?? 0, kind: "money" },
    {
      label: "Waiting to go out",
      value: row?.toSend ?? 0,
      kind: "count",
      // The only one here that is somebody's job today.
      tone: (row?.toSend ?? 0) > 0 ? "bad" : "plain",
    },
    { label: "Not yet paid", value: row?.unpaid ?? 0, kind: "count" },
    { label: "On sale", value: stock?.published ?? 0, kind: "count" },
  ];
}

/**
 * The Shop's own front page.
 *
 * The figures, six months of takings, what is waiting to be sent, and what
 * actually sells. The last is the one a shopkeeper cannot get anywhere else
 * without reading every order.
 */
export async function shopDashboard(organizationId: string) {
  /*
   * Six of the business's months, with the month boundary above.
   *
   * The chart was UTC while the card above it moved to the business's own
   * month, and a figure and the last bar of the chart under it must say the
   * same thing. So the window opens where the business's month opened, and
   * each order is bucketed by the month it was placed in there — `placedAt`
   * is stored as UTC wall time, read as UTC and then turned into theirs.
   */
  const zone = await timezoneFor(organizationId);
  const since = monthBegan(new Date(), zone, 5);
  const month = sql<string>`to_char((${shopOrders.placedAt} at time zone 'UTC') at time zone ${zone ?? "UTC"}, 'YYYY-MM')`;
  const live = and(
    eq(shopOrders.organizationId, organizationId),
    eq(shopOrders.testMode, false),
    eq(shopOrders.rehearsal, false),
  );

  const [months, waiting, best] = await Promise.all([
    db
      .select({
        month,
        // In the business's own money. A shop with a region priced in euros
        // was adding euro cents to dollar cents and the chart drew the total
        // in one of them — six months of a figure that was never true in any
        // currency. Null at par, which is every single-currency shop.
        soldCents: SOLD_IN_BASE.mapWith(asTotal),
      })
      .from(shopOrders)
      .where(
        and(
          live,
          gte(shopOrders.placedAt, since),
          sql`${shopOrders.status} in ('paid', 'fulfilled')`,
        ),
      )
      // By position: the zone is a bound parameter, and Postgres will not
      // match `$1` in the select list to `$2` in the grouping as one thing.
      .groupBy(sql`1`)
      .orderBy(sql`1`),

    db
      .select({
        id: shopOrders.id,
        number: shopOrders.number,
        customerName: shopOrders.customerName,
        totalCents: shopOrders.totalCents,
        // Each order in the money it was paid in, not the shop's.
        currency: shopOrders.currency,
        placedAt: shopOrders.placedAt,
      })
      .from(shopOrders)
      .where(
        and(
          live,
          eq(shopOrders.status, "paid"),
          sql`${shopOrders.fulfillmentStatus} <> 'fulfilled'`,
        ),
      )
      .orderBy(shopOrders.placedAt)
      .limit(10),

    /**
     * What sells, by what was taken for it rather than by how many moved.
     *
     * Counting units makes the cheapest thing the best seller, which is true
     * and useless: a shop decides what to reorder by what it earns.
     */
    db
      .select({
        name: shopOrderLines.name,
        // A line's worth is what it was sold for; the table keeps the unit
        // price and the count, not the product of them. In the business's own
        // money, at the order's rate: a line sold in euros was added to the
        // dollar lines beside it as though it were dollars.
        soldCents:
          sql<number>`coalesce(sum(${LINE_IN_BASE}), 0)::bigint`.mapWith(
            asTotal,
          ),
        units:
          sql<number>`coalesce(sum(${shopOrderLines.quantity}), 0)::bigint`.mapWith(
            asTotal,
          ),
      })
      .from(shopOrderLines)
      .innerJoin(shopOrders, eq(shopOrders.id, shopOrderLines.orderId))
      .where(
        and(
          live,
          gte(shopOrders.placedAt, since),
          sql`${shopOrders.status} in ('paid', 'fulfilled')`,
        ),
      )
      .groupBy(shopOrderLines.name)
      .orderBy(sql`coalesce(sum(${LINE_IN_BASE}), 0) desc`)
      .limit(8),
  ]);

  /*
   * A shop with products on sale and no payment processor connected looks
   * open and cannot take a penny: shoppers found out at Pay. Said on the
   * owner's front page, where it can be fixed.
   */
  const [onSale] = await db
    .select({ id: shopProducts.id })
    .from(shopProducts)
    .where(
      and(
        eq(shopProducts.organizationId, organizationId),
        eq(shopProducts.status, "published"),
      ),
    )
    .limit(1);
  const cannotTakePayments =
    onSale !== undefined && (await activeAccount(organizationId)) === null;

  return {
    figures: await shopFigures(organizationId),
    months,
    waiting,
    best,
    cannotTakePayments,
  };
}

export function registerShopSummary(ctx: ModuleContext) {
  ctx.app.get(
    "/api/shop/dashboard",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c) =>
      c.json(await shopDashboard(activeOrganizationId(c.get("session")))),
  );

  ctx.registerSummary({
    id: "shop",
    label: "Shop",
    icon: "store",
    opens: "shop-dashboard",
    requires: { shop: ["read"] },
    load: shopFigures,
  });
}

/**
 * What the Shop can find, for the box that searches everything.
 *
 * Products by name and by SKU — somebody holding a box reads the code off it —
 * and orders by number and by who they were for. An order number is what a
 * customer quotes on the phone, and it is the one string in this module worth
 * being findable from anywhere in the product.
 */
export function registerShopSearch(ctx: ModuleContext) {
  ctx.registerSearch({
    requires: { shop: ["read"] },
    find: async ({ organizationId, q, limit }) => {
      const term = `%${q.replace(/[\\%_]/g, (ch: string) => `\\${ch}`)}%`;
      const hits: SearchHit[] = [];

      const products = await db
        .select({
          id: shopProducts.id,
          name: shopProducts.name,
          status: shopProducts.status,
        })
        .from(shopProducts)
        .where(
          and(
            eq(shopProducts.organizationId, organizationId),
            ilike(shopProducts.name, term),
          ),
        )
        .limit(limit);
      for (const product of products) {
        hits.push({
          kind: "Product",
          title: product.name,
          subtitle: product.status,
          opens: { moduleId: "shop-products", recordId: product.id },
          score: scoreFor(q, product.name),
        });
      }

      /*
       * By SKU as well, and separately.
       *
       * A SKU lives on the variant rather than the product, so a shop where the
       * codes are the memorable thing — which is most shops with a stock room —
       * would otherwise be unsearchable by the only string its staff use.
       */
      const bySku = await db
        .select({
          id: shopProducts.id,
          name: shopProducts.name,
          sku: shopVariants.sku,
        })
        .from(shopVariants)
        .innerJoin(shopProducts, eq(shopProducts.id, shopVariants.productId))
        .where(
          and(
            eq(shopVariants.organizationId, organizationId),
            ilike(shopVariants.sku, term),
          ),
        )
        .limit(limit);
      for (const found of bySku) {
        if (hits.some((hit) => hit.opens.recordId === found.id)) continue;
        hits.push({
          kind: "Product",
          title: found.name,
          subtitle: found.sku,
          opens: { moduleId: "shop-products", recordId: found.id },
          score: scoreFor(q, found.sku ?? ""),
        });
      }

      const orders = await db
        .select({
          id: shopOrders.id,
          number: shopOrders.number,
          name: shopOrders.customerName,
          email: shopOrders.email,
          status: shopOrders.status,
        })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, organizationId),
            or(
              ilike(shopOrders.number, term),
              ilike(shopOrders.customerName, term),
              ilike(shopOrders.email, term),
            ),
          ),
        )
        .limit(limit);
      for (const order of orders) {
        hits.push({
          kind: "Order",
          title: order.number,
          subtitle: order.name ?? order.email ?? order.status,
          opens: { moduleId: "shop-orders", recordId: order.id },
          score: scoreFor(q, order.number),
        });
      }

      return hits;
    },
  });
}
