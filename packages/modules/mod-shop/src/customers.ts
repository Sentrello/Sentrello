import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, inArray, schema, sql } from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { shopCustomers } from "./schema";
import { shopOrders } from "./schema-sales";

/**
 * Who has bought, and what they are worth.
 *
 * The reference has a Customers section and a business expects one. What it must not
 * be is a second list of people: the platform already has contacts, every
 * module ties into them, and a shop keeping its own would be a second place to
 * forget somebody asked to be forgotten.
 *
 * So this is derived. A customer is the set of orders sharing an email
 * address, joined to the CRM contact the shop already creates when somebody
 * buys. Nothing is stored, which means nothing can drift and there is no
 * second row to delete when a person exercises their rights.
 */

export interface ShopCustomer {
  email: string;
  name: string | null;
  contactId: string | null;
  orders: number;
  /** Only what was actually taken; a pending order is not money. */
  spentCents: number;
  currency: string;
  firstOrderAt: string;
  lastOrderAt: string;
}

/** Money only counts once it has arrived. */
const PAID = new Set(["paid", "fulfilled", "refunded"]);

/**
 * What a customer has spent, in the business's own money.
 *
 * This added `paidCents` across every order and labelled the sum with whichever
 * currency their *first* order happened to be in — so a customer who bought once
 * in euros and once in dollars was shown a figure that was neither, and the list
 * was sorted by it. Each order carries the rate it was placed at, and that is
 * what gets added up.
 *
 * No rate means the business has never priced that currency, and it counts at
 * par — which is what this did for every currency before, so a shop selling in
 * one currency sees the same figures it always saw.
 */
function spentInBase(order: {
  paidCents: number;
  /**
   * What went back. A customer who bought a coat and returned it has spent
   * nothing, and was shown as one of the best customers the shop had.
   */
  refundedCents?: number;
  rateMicro: number | null;
}): number {
  const kept = order.paidCents - (order.refundedCents ?? 0);
  return Math.round((kept * (order.rateMicro ?? 1_000_000)) / 1_000_000);
}

export function summarise(
  /** The business's own currency, which every spend figure is now in. */
  base: string,
  orders: {
    email: string | null;
    customerName: string | null;
    contactId: string | null;
    status: string;
    paidCents: number;
    refundedCents?: number;
    rateMicro: number | null;
    currency: string;
    placedAt: Date;
  }[],
): ShopCustomer[] {
  const byEmail = new Map<string, ShopCustomer>();

  for (const order of orders) {
    // No address, no customer: a guest order with nothing to key on cannot be
    // matched to a person, and inventing a key would merge strangers.
    const email = order.email?.trim().toLowerCase();
    if (!email) continue;

    const placed = order.placedAt.toISOString();
    const current = byEmail.get(email);
    if (!current) {
      byEmail.set(email, {
        email,
        name: order.customerName,
        contactId: order.contactId,
        orders: 1,
        spentCents: PAID.has(order.status) ? spentInBase(order) : 0,
        currency: base,
        firstOrderAt: placed,
        lastOrderAt: placed,
      });
      continue;
    }

    current.orders += 1;
    if (PAID.has(order.status)) current.spentCents += spentInBase(order);
    // The most recent name and contact win: people change both.
    if (placed > current.lastOrderAt) {
      current.lastOrderAt = placed;
      current.name = order.customerName ?? current.name;
      current.contactId = order.contactId ?? current.contactId;
    }
    if (placed < current.firstOrderAt) current.firstOrderAt = placed;
  }

  return [...byEmail.values()].sort(
    (a, b) => b.spentCents - a.spentCents || a.email.localeCompare(b.email),
  );
}

export function registerCustomers(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/shop/customers",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /**
       * Aggregate first, then page — in the database.
       *
       * Paging before aggregating would change what the numbers mean: page
       * two would re-rank whatever orders landed on it rather than continue
       * the ranking of everybody who has bought. This used to read every
       * order the shop had ever taken into memory on each load and each
       * keystroke of the search; the same arithmetic as `summarise`, grouped
       * here, reads one page.
       */
      const key = sql<string>`lower(btrim(${shopOrders.email}))`;
      const kept = sql`(${shopOrders.paidCents} - coalesce(${shopOrders.refundedCents}, 0))::numeric`;
      const customers = db
        .select({
          email: sql<string>`${key}`.as("email"),
          // The most recent name and contact win: people change both.
          name: sql<
            string | null
          >`(array_agg(${shopOrders.customerName} order by ${shopOrders.placedAt} desc) filter (where ${shopOrders.customerName} is not null))[1]`.as(
            "name",
          ),
          contactId: sql<
            string | null
          >`((array_agg(${shopOrders.contactId} order by ${shopOrders.placedAt} desc) filter (where ${shopOrders.contactId} is not null))[1])::text`.as(
            "contact_id",
          ),
          orders: sql<number>`count(*)::int`.as("orders"),
          // Math.round's half-up, per order, as `spentInBase` does it.
          spentCents:
            sql<number>`coalesce(sum(floor(${kept} * coalesce(${shopOrders.rateMicro}, 1000000) / 1000000 + 0.5)) filter (where ${shopOrders.status} in ('paid', 'fulfilled', 'refunded')), 0)::float8`.as(
              "spent_cents",
            ),
          firstOrderAt: sql`min(${shopOrders.placedAt})`
            .mapWith(shopOrders.placedAt)
            .as("first_order_at"),
          lastOrderAt: sql`max(${shopOrders.placedAt})`
            .mapWith(shopOrders.placedAt)
            .as("last_order_at"),
        })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, orgId),
            // No address, no customer: a guest order with nothing to key on
            // cannot be matched to a person.
            sql`${key} <> ''`,
          ),
        )
        .groupBy(key)
        .as("customers");

      // A literal match, as `includes` was: no wildcards in what was typed.
      const q = (c.req.query("q") ?? "").trim().toLowerCase();
      const matching = q
        ? sql`(strpos(${customers.email}, ${q}) > 0 or strpos(lower(coalesce(${customers.name}, '')), ${q}) > 0)`
        : undefined;

      /*
       * Spend is the only sort on offer, so `sort` is not read: any other
       * value, `constructor` included, gets this order. Name and last order
       * would each need a tie-break decided before they are offered. Ties go
       * by address in either direction.
       */
      const bySpend =
        c.req.query("order") === "asc"
          ? asc(customers.spentCents)
          : desc(customers.spentCents);

      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );
      const base = await baseCurrency(orgId);
      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(customers)
        .where(matching);
      const paged: ShopCustomer[] = (
        await db
          .select()
          .from(customers)
          .where(matching)
          .orderBy(bySpend, asc(customers.email))
          .limit(perPage)
          .offset((page - 1) * perPage)
      ).map((row) => ({
        email: row.email,
        name: row.name,
        contactId: row.contactId,
        orders: row.orders,
        spentCents: row.spentCents,
        currency: base,
        firstOrderAt: (row.firstOrderAt as Date).toISOString(),
        lastOrderAt: (row.lastOrderAt as Date).toISOString(),
      }));

      /**
       * The CRM record, where there is one.
       *
       * It is what makes this useful rather than a report: somebody looking at
       * a repeat buyer wants the notes, the tasks and the deals that are
       * already on that contact. Looked up only for the page shown — the
       * business's whole customer list can be large, and the point of paging
       * was to stop reading more than a screen needs.
       */
      const contactIds = paged
        .map((customer) => customer.contactId)
        .filter((id): id is string => Boolean(id));
      const contacts = contactIds.length
        ? await db
            .select({
              id: schema.contacts.id,
              name: schema.contacts.name,
            })
            .from(schema.contacts)
            .where(
              and(
                eq(schema.contacts.organizationId, orgId),
                inArray(schema.contacts.id, contactIds),
              ),
            )
        : [];
      const named = new Map(contacts.map((row) => [row.id, row.name]));

      /*
       * Whether they have an account here, and when they last used it.
       *
       * `shop_customers.last_sign_in_at` is written at every sign-in and was
       * read by nothing, so this screen could not tell a guest who typed their
       * address at the checkout from somebody with an account they use every
       * month. Those are different customers to a shopkeeper: one has a
       * password to reset and an order history of their own.
       *
       * Looked up only for the page shown, like the contacts above it.
       */
      const emails = paged.map((customer) => customer.email);
      const accounts = emails.length
        ? await db
            .select({
              email: shopCustomers.email,
              lastSignInAt: shopCustomers.lastSignInAt,
            })
            .from(shopCustomers)
            .where(
              and(
                eq(shopCustomers.organizationId, orgId),
                inArray(shopCustomers.email, emails),
              ),
            )
        : [];
      const signedIn = new Map(
        accounts.map((row) => [row.email, row.lastSignInAt]),
      );

      return c.json({
        customers: paged.map((customer) => ({
          ...customer,
          hasAccount: signedIn.has(customer.email),
          // Null for an account that was made and never signed into — which is
          // a different thing again from having no account.
          lastSignInAt: signedIn.get(customer.email) ?? null,
          // Only a contact this business owns; a stale id from a deleted
          // record simply has no name rather than a broken link.
          contactId:
            customer.contactId && named.has(customer.contactId)
              ? customer.contactId
              : null,
          contactName: customer.contactId
            ? (named.get(customer.contactId) ?? null)
            : null,
        })),
        total: counted?.total ?? 0,
        page,
        perPage,
      });
    },
  );

  /**
   * One customer: everything they have bought, and where it went.
   *
   * Keyed by email rather than by an id, because a customer here is not a row
   * — it is every order that shares an address. Somebody who bought twice
   * under two spellings of their name is one person to this screen and two to
   * a table that stored them.
   */
  ctx.app.get(
    "/api/shop/customers/:email",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const email = decodeURIComponent(c.req.param("email") ?? "")
        .trim()
        .toLowerCase();
      if (!email) return c.json({ error: "not found" }, 404);

      const orders = await db
        .select()
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, orgId),
            sql`lower(${shopOrders.email}) = ${email}`,
          ),
        )
        .orderBy(desc(shopOrders.placedAt));
      if (orders.length === 0) return c.json({ error: "not found" }, 404);

      const [summary] = summarise(await baseCurrency(orgId), orders);
      return c.json({
        customer: summary,
        orders: orders.map((order) => ({
          id: order.id,
          number: order.number,
          status: order.status,
          fulfillmentStatus: order.fulfillmentStatus,
          currency: order.currency,
          totalCents: order.totalCents,
          paidCents: order.paidCents,
          refundedCents: order.refundedCents,
          placedAt: order.placedAt,
          shippingAddress: order.shippingAddress,
        })),
      });
    },
  );
}
