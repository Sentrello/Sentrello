import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, ilike, or, schema } from "@sentrello/db";
import { fits } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { resolveOrderType } from "./order-types";
import {
  type OrderType,
  tables,
  ticketTables,
  tickets,
  wayPrices,
} from "./schema";
import { shop } from "./shop-api";

/**
 * What a way of selling changes about a sale, asked of one ticket.
 *
 * The four boxes on the Serving screen that were stored and decided nothing —
 * ask which table, money first, paying ends it, needs a customer — are each
 * answered here, once, so the line, the kitchen and the tender ask the same
 * function rather than reading a flag three slightly different ways.
 */

type Ticket = typeof tickets.$inferSelect;

/** The way this ticket was rung under. Null only for a type since deleted. */
export function wayOf(
  organizationId: string,
  ticket: Ticket,
): Promise<OrderType | null> {
  return resolveOrderType(
    organizationId,
    ticket.orderTypeId ?? ticket.orderType,
  );
}

/**
 * Why nothing can be rung onto this ticket yet, or null.
 *
 * **Ask which table** means the table comes before the items. Only where there
 * is a room to choose from: a business that ticked the box and never drew a
 * floor plan has nothing to ask, and a till that refused every eat-in sale
 * until somebody drew one would be a till that teaches people to untick it.
 */
export async function waitingForATable(
  organizationId: string,
  ticket: Ticket,
  way: OrderType | null,
): Promise<string | null> {
  if (!way?.showsTableSelection) return null;
  const [anyTable] = await db
    .select({ id: tables.id })
    .from(tables)
    .where(
      and(eq(tables.organizationId, organizationId), eq(tables.active, true)),
    )
    .limit(1);
  if (!anyTable) return null;
  const [seated] = await db
    .select({ id: ticketTables.tableId })
    .from(ticketTables)
    .where(eq(ticketTables.ticketId, ticket.id))
    .limit(1);
  return seated ? null : `${way.name} needs a table — pick one first`;
}

/**
 * Why this ticket cannot be paid yet, or null.
 *
 * **Needs a customer** is enforced where the money is taken rather than where
 * the sale starts, because a delivery is rung while the caller is still giving
 * their name. It has to be known by the time the sale becomes an order.
 */
export function waitingForACustomer(
  ticket: Ticket,
  way: OrderType | null,
): string | null {
  if (!way?.requiresCustomer || ticket.contactId) return null;
  return `${way.name} needs a customer — add who it is for before taking the money`;
}

/**
 * Why the kitchen cannot have this yet, or null.
 *
 * **Money first** is counter service: ring it, pay, and then it goes through.
 * The tender sends it the moment it is paid, so the only thing left to refuse
 * is somebody pressing Send before then — food made for a customer who walks
 * off without paying is exactly what the box exists to stop.
 */
export function waitingForTheMoney(
  ticket: Ticket,
  way: OrderType | null,
): string | null {
  if (!way?.prepaid || ticket.orderId) return null;
  return `${way.name} is paid for first — it goes to the kitchen when the money is in`;
}

/**
 * What one of these costs when it is sold this way, or null for the usual.
 *
 * Handed to Shop as the line's own price, where it stands in for the
 * catalogue's: taxed, discounted and posted by the same arithmetic, so a
 * takeaway price on a shop whose prices include tax includes tax too.
 */
export async function wayPrice(
  organizationId: string,
  orderTypeId: string | null,
  variantId: string,
): Promise<number | null> {
  if (!orderTypeId) return null;
  const [row] = await db
    .select({ priceCents: wayPrices.priceCents })
    .from(wayPrices)
    .where(
      and(
        eq(wayPrices.organizationId, organizationId),
        eq(wayPrices.orderTypeId, orderTypeId),
        eq(wayPrices.variantId, variantId),
      ),
    )
    .limit(1);
  return row?.priceCents ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerWays(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** Every price set for a way of selling, for the screen that sets them. */
  ctx.app.get(
    "/api/pos/way-prices",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(wayPrices)
        .where(eq(wayPrices.organizationId, orgId));
      return c.json({ prices: rows });
    },
  );

  /**
   * Set one, or take it away with a null price.
   *
   * A manager's: a price is the business's decision, and one changed from a
   * counter in the middle of a queue is a price nobody agreed.
   */
  ctx.app.put(
    "/api/pos/way-prices",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const variantId = asText(body.variantId, "variantId");
      const orderTypeId = asText(body.orderTypeId, "orderTypeId");
      if (!UUID.test(variantId) || !UUID.test(orderTypeId)) {
        return c.json({ error: "say which product and which way" }, 400);
      }
      const way = await resolveOrderType(orgId, orderTypeId);
      if (!way || way.id !== orderTypeId) {
        return c.json({ error: "that is not a way of selling here" }, 404);
      }
      // The variant too: a price kept against another business's product is
      // a row about something this business does not sell.
      if (!(await shop().productOfVariant(orgId, variantId))) {
        return c.json({ error: "that is not a product here" }, 404);
      }

      if (body.priceCents === null) {
        await db
          .delete(wayPrices)
          .where(
            and(
              eq(wayPrices.organizationId, orgId),
              eq(wayPrices.variantId, variantId),
              eq(wayPrices.orderTypeId, orderTypeId),
            ),
          );
        return c.json({ price: null });
      }
      if (
        typeof body.priceCents !== "number" ||
        !Number.isInteger(body.priceCents) ||
        body.priceCents < 0
      ) {
        return c.json({ error: "a price is a whole number of cents" }, 400);
      }
      fits(body.priceCents, "priceCents");

      const [row] = await db
        .insert(wayPrices)
        .values({
          organizationId: orgId,
          variantId,
          orderTypeId,
          priceCents: body.priceCents,
        })
        .onConflictDoUpdate({
          target: [wayPrices.variantId, wayPrices.orderTypeId],
          set: { priceCents: body.priceCents },
          // The unique pair is not org-scoped, so the update is: another
          // business's row is never the one this writes over.
          setWhere: eq(wayPrices.organizationId, orgId),
        })
        .returning();
      return c.json({ price: row ?? null });
    },
  );

  /**
   * Somebody to ring a sale against, found by what the caller says.
   *
   * The CRM's own people, read through the till rather than through Contacts:
   * somebody on a counter needs to find "Dave, the usual" without being able
   * to read the whole customer list, so this answers a name, a phone number
   * or an address, a handful at a time, and nothing else about them.
   */
  ctx.app.get(
    "/api/pos/customers",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const q = asText(c.req.query("q"), "q").trim().slice(0, 80);
      if (q.length < 2) return c.json({ customers: [] });
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      const rows = await db
        .select({
          id: schema.contacts.id,
          name: schema.contacts.name,
          phone: schema.contacts.phone,
          email: schema.contacts.email,
        })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.organizationId, orgId),
            or(
              ilike(schema.contacts.name, like),
              ilike(schema.contacts.phone, like),
              ilike(schema.contacts.email, like),
            ),
          ),
        )
        .orderBy(asc(schema.contacts.name))
        .limit(8);
      return c.json({ customers: rows });
    },
  );

  /**
   * Somebody new, made from the counter.
   *
   * A first-time caller is the ordinary case for a delivery, and sending the
   * person on the phone to the CRM to make a record is a phone call on hold.
   * A name, and a phone or an email if they gave one. It is the same contact
   * the rest of the platform reads: the next order finds it.
   */
  ctx.app.post(
    "/api/pos/customers",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim().slice(0, 120);
      if (!name) return c.json({ error: "a customer needs a name" }, 400);
      const phone = asText(body.phone, "phone").trim().slice(0, 30) || null;
      const email = asText(body.email, "email").trim().slice(0, 200) || null;
      const [made] = await db
        .insert(schema.contacts)
        .values({ organizationId: orgId, name, phone, email })
        .returning({
          id: schema.contacts.id,
          name: schema.contacts.name,
          phone: schema.contacts.phone,
          email: schema.contacts.email,
        });
      return c.json({ customer: made }, 201);
    },
  );

  /** Who this sale is for, or nobody with a null. */
  ctx.app.put(
    "/api/pos/tickets/:id/customer",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.id, c.req.param("id") ?? ""),
            eq(tickets.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      // Once paid the order is somebody's already; changing it from a till
      // afterwards would move a sale between two people's records.
      if (ticket.status !== "open") {
        return c.json({ error: "that sale is already paid for" }, 409);
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const contactId =
        body.contactId === null ? null : asText(body.contactId, "contactId");
      if (contactId !== null) {
        if (!UUID.test(contactId)) {
          return c.json({ error: "no such customer" }, 404);
        }
        const [found] = await db
          .select({ id: schema.contacts.id })
          .from(schema.contacts)
          .where(
            and(
              eq(schema.contacts.organizationId, orgId),
              eq(schema.contacts.id, contactId),
            ),
          )
          .limit(1);
        if (!found) return c.json({ error: "no such customer" }, 404);
      }
      await db
        .update(tickets)
        .set({ contactId })
        .where(
          and(eq(tickets.id, ticket.id), eq(tickets.organizationId, orgId)),
        );
      return c.json({ contactId });
    },
  );

  /**
   * Ending a sale that paying did not end.
   *
   * A delivery is paid and out until the driver is back; a tab has settled and
   * is still at the table. Neither is open for anything — no lines, no money —
   * and this takes it off the open list and frees the table.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/end",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [ended] = await db
        .update(tickets)
        .set({ awaitingClose: false })
        .where(
          and(
            eq(tickets.id, c.req.param("id") ?? ""),
            eq(tickets.organizationId, orgId),
            eq(tickets.awaitingClose, true),
          ),
        )
        .returning({ id: tickets.id });
      if (!ended) {
        return c.json(
          { error: "that sale is not paid and waiting to be ended" },
          409,
        );
      }
      return c.json({ ended: true });
    },
  );
}
