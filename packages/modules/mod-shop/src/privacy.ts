import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNull, lt, schema, sql } from "@sentrello/db";
import { contactHasEmail } from "@sentrello/db/crm";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { shopCustomers } from "./schema";
import {
  shopCheckoutLines,
  shopCheckouts,
  shopOrderEvents,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";

/**
 * What a shop owes the people who buy from it.
 *
 * A shop holds more personal data than any other part of this product — a
 * name, an address, an email and a purchase history — and a self-hosted
 * business is the data controller for all of it. So the two things the law
 * actually asks for are here, as endpoints rather than as advice:
 *
 *  - **Everything we hold about this person**, in one response, so a subject
 *    access request takes a minute rather than an afternoon of SQL.
 *  - **Erasure that does not destroy the books.** This is the part everybody
 *    gets wrong in one direction or the other. Deleting the order loses a
 *    sale the business must keep for tax; keeping the order intact ignores the
 *    request. The answer is to erase the person and keep the transaction: the
 *    name, email, phone and street address go, the totals, the tax and the
 *    line items stay, and the order is marked as erased so nobody wonders.
 *
 * And the third thing, which is not a request but a duty: **baskets nobody
 * came back to are swept**, because an abandoned checkout holds an address for
 * a sale that never happened.
 */

const PERSONAL = {
  email: null,
  customerName: null,
  shippingAddress: null,
  billingAddress: null,
} as const;

/** What is left on an order once the person has been erased from it. */
export function erasedOrder(order: {
  number: string;
  totalCents: number;
  placedAt: Date;
}): string {
  return `${order.number} kept for tax: ${order.totalCents} cents on ${order.placedAt.toISOString().slice(0, 10)}`;
}

/**
 * Gathering and erasing, as functions rather than only as routes.
 *
 * The shop had these as two routes and nothing else could reach them, so the
 * platform-wide answer to "what do you hold about me" would have had to
 * reimplement what this file already does carefully — anonymising an order
 * while keeping the sale, sweeping the basket, noting it in the order's own
 * history. Two implementations of an erasure is how one of them quietly stops
 * matching the other, on the operation nobody can undo.
 *
 * So the routes and `registerPersonalData` below call the same two functions.
 */
export async function shopDataFor(orgId: string, email: string) {
  const address = email.trim().toLowerCase();

  /*
   * Matched in the database, not by reading the shop into memory.
   *
   * Both of these used to select every order and every basket the business had
   * ever taken and filter the arrays in JavaScript. The answer was right and
   * got slower every day the shop traded — and this is the erasure path, so
   * the one request that must not time out is the one that read the most.
   * The fold stays, because nothing lowercases what a buyer types at checkout.
   */
  const orders = await db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.organizationId, orgId),
        sql`lower(${shopOrders.email}) = ${address}`,
      ),
    );

  const lines = orders.length
    ? await db
        .select()
        .from(shopOrderLines)
        .where(
          inArray(
            shopOrderLines.orderId,
            orders.map((o) => o.id),
          ),
        )
    : [];

  const baskets = await db
    .select()
    .from(shopCheckouts)
    .where(
      and(
        eq(shopCheckouts.organizationId, orgId),
        sql`lower(${shopCheckouts.email}) = ${address}`,
      ),
    );

  /*
   * And the account they signed up for, which this answered about twice and
   * disclosed neither time.
   *
   * A shop account holds an email, a name, a password hash and when they last
   * signed in. It is not an order and not a basket, so neither query above
   * touched it: a subject access request told somebody the business held their
   * orders and said nothing about the login they use every month, and the
   * erasure below left the account standing — so a person who had asked to be
   * forgotten could still sign in, with a credential still on file.
   *
   * The hash is never returned. That it exists is the disclosable fact; the
   * value is not something to hand anybody, including its owner.
   */
  const [account] = await db
    .select({
      id: shopCustomers.id,
      email: shopCustomers.email,
      name: shopCustomers.name,
      createdAt: shopCustomers.createdAt,
      lastSignInAt: shopCustomers.lastSignInAt,
    })
    .from(shopCustomers)
    .where(
      and(
        eq(shopCustomers.organizationId, orgId),
        sql`lower(${shopCustomers.email}) = ${address}`,
      ),
    )
    .limit(1);

  return { orders, lines, baskets, account: account ?? null };
}

/**
 * The CRM record behind an address, for a subject access request.
 *
 * A function rather than four lines in the route, because the route could not
 * be asked what it matched on: it read every contact the business had and
 * found the primary column in JavaScript, so a customer with two addresses was
 * told the business held no contact record for them — and one whose duplicate
 * had been merged away, which turns the old primary into a secondary, was told
 * the same about the address they had used for years.
 *
 * `null` means one thing: nobody in this business is at that address.
 */
export async function crmContactFor(orgId: string, email: string) {
  const [contact] = await db
    .select({
      id: schema.contacts.id,
      name: schema.contacts.name,
      email: schema.contacts.email,
    })
    .from(schema.contacts)
    .where(
      and(eq(schema.contacts.organizationId, orgId), contactHasEmail(email)),
    )
    .limit(1);
  return contact ?? null;
}

export async function eraseShopData(orgId: string, email: string) {
  const { orders, baskets, account } = await shopDataFor(orgId, email);

  for (const order of orders) {
    await db
      .update(shopOrders)
      .set({ ...PERSONAL, contactId: null })
      .where(eq(shopOrders.id, order.id));

    // The order's own history says what happened to it, so an accountant
    // reading it later is not left wondering where the customer went.
    await db.insert(shopOrderEvents).values({
      organizationId: orgId,
      orderId: order.id,
      type: "note",
      body: erasedOrder(order),
    });
  }

  // An open basket is not a record of anything: it goes entirely.
  for (const basket of baskets) {
    await db
      .delete(shopCheckoutLines)
      .where(eq(shopCheckoutLines.checkoutId, basket.id));
    await db.delete(shopCheckouts).where(eq(shopCheckouts.id, basket.id));
  }

  /*
   * And the account, entirely, which is the one thing here that is a credential.
   *
   * Nothing a business must keep: the sale is kept on the order, anonymised
   * above, and no order points at this row. What it holds is an email, a name
   * and a password hash — so leaving it meant a person who had asked to be
   * forgotten could still sign in to the shop afterwards.
   *
   * Their sessions go with it, by the cascade on `shopCustomerSessions`, which
   * is what makes this take effect rather than wait for a cookie to expire.
   */
  const removedAccount = account
    ? (await db.delete(shopCustomers).where(eq(shopCustomers.id, account.id)))
        .count > 0
    : false;

  return {
    erased: orders.length,
    basketsRemoved: baskets.length,
    accountRemoved: removedAccount,
  };
}

export function registerPrivacy(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * The same two answers, offered to the platform rather than only to this
   * module's own screen.
   *
   * A person asking a business what it holds does not know the Shop module from
   * the CRM and asks once. These call the functions above, so the shop's screen
   * and the platform-wide request cannot drift apart.
   */
  ctx.registerPersonalData({
    id: "shop",
    label: "Orders and carts",
    retention:
      "Orders are kept for as long as the business must keep its sales records. The person can be erased from them; the sale stays. A shop account and an abandoned cart are not records of anything and go entirely.",

    export: async (orgId, subject) => {
      if (!subject.email) return [];
      const { orders, lines, baskets, account } = await shopDataFor(
        orgId,
        subject.email,
      );
      return [
        // First, because it is the one somebody would be surprised to be told
        // about: an account they signed up for and may have forgotten.
        ...(account
          ? [
              {
                kind: "Shop account",
                reference: account.email,
                data: {
                  email: account.email,
                  name: account.name,
                  createdAt: account.createdAt,
                  lastSignInAt: account.lastSignInAt,
                  // That there is one, never the value of it.
                  password: "set — not disclosed, to anybody",
                },
              },
            ]
          : []),
        ...orders.map((order) => ({
          kind: "Order",
          reference: order.number,
          data: {
            number: order.number,
            placedAt: order.placedAt,
            totalCents: order.totalCents,
            email: order.email,
            customerName: order.customerName,
            shippingAddress: order.shippingAddress,
            billingAddress: order.billingAddress,
            lines: lines.filter((line) => line.orderId === order.id),
          },
        })),
        ...baskets.map((basket) => ({
          kind: "Cart they did not finish",
          reference: String(basket.createdAt),
          data: { email: basket.email, createdAt: basket.createdAt },
        })),
      ];
    },

    erase: async (orgId, subject) => {
      if (!subject.email) return { removed: [], kept: [] };
      const done = await eraseShopData(orgId, subject.email);
      return {
        removed: [
          ...(done.accountRemoved
            ? ["their shop account and every session it had open, entirely"]
            : []),
          ...(done.erased
            ? [`their name and address from ${done.erased} orders`]
            : []),
          ...(done.basketsRemoved
            ? [`${done.basketsRemoved} unfinished carts, entirely`]
            : []),
        ],
        kept: done.erased
          ? [
              {
                what: `${done.erased} orders — their totals, tax and lines`,
                why: "a business must keep records of what it sold; it need not keep who bought it",
              },
            ]
          : [],
      };
    },
  });

  /**
   * Everything this shop holds about one address.
   *
   * Behind the shop's own read permission, because it is somebody's purchase
   * history and the answer to "who else can see this" should be short.
   */
  ctx.app.get(
    "/api/shop/privacy/export",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const email = (c.req.query("email") ?? "").trim().toLowerCase();
      if (!email) return c.json({ error: "an email address is needed" }, 400);

      const { orders: mine, lines, baskets } = await shopDataFor(orgId, email);

      // The CRM record, because the shop creates one when somebody buys and a
      // subject access request means everything, not everything in one module.
      const contact = await crmContactFor(orgId, email);

      return c.json({
        email,
        orders: mine.map((order) => ({
          ...order,
          lines: lines.filter((line) => line.orderId === order.id),
        })),
        openBaskets: baskets,
        crmContact: contact,
        /*
         * Said rather than inferred. An export with nothing in it is the
         * answer to "we hold nothing about this person", and it looked
         * identical to an address the matching had failed to recognise — which
         * is exactly how the primary-column bug survived, because the only
         * place anybody would have seen it said the same thing either way.
         */
        matched: contact !== null || mine.length > 0 || baskets.length > 0,
      });
    },
  );

  /**
   * Erasing the person, keeping the sale.
   *
   * Deliberately not a delete. A business is required to keep records of what
   * it sold; it is not required to keep who bought it once they have asked to
   * be forgotten. Everything that identifies them goes; the money stays.
   */
  ctx.app.post(
    "/api/shop/privacy/erase",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        email?: unknown;
      };
      const email = asText(body.email, "email").trim().toLowerCase();
      if (!email) return c.json({ error: "an email address is needed" }, 400);

      const done = await eraseShopData(orgId, email);

      return c.json({
        erased: done.erased,
        basketsRemoved: done.basketsRemoved,
        /**
         * Said plainly, because the person doing this has to answer for it:
         * the sale is still in the books and that is lawful, but the shop no
         * longer knows whose it was.
         */
        kept: "order totals, tax and lines, which the business must keep",
      });
    },
  );
}

/**
 * Baskets nobody came back to.
 *
 * Two reasons, and the second is the one that gets forgotten: stock held for a
 * sale that never happened, and an address kept for a person who never bought
 * anything. Run on a schedule; returns what it did so a run can be read.
 */
export async function sweepAbandonedBaskets(
  olderThanHours = 72,
  now = new Date(),
): Promise<{ removed: number; stockReturned: number }> {
  const cutoff = new Date(now.getTime() - olderThanHours * 3600_000);

  const stale = await db
    .select()
    .from(shopCheckouts)
    .where(
      and(
        isNull(shopCheckouts.completedAt),
        lt(shopCheckouts.updatedAt, cutoff),
        // A till's open bill is held on one of these. A tab left over a long
        // weekend is still a tab, not an abandoned basket.
        eq(shopCheckouts.inPerson, false),
      ),
    );
  if (stale.length === 0) return { removed: 0, stockReturned: 0 };

  const lines = await db
    .select()
    .from(shopCheckoutLines)
    .where(
      inArray(
        shopCheckoutLines.checkoutId,
        stale.map((row) => row.id),
      ),
    );

  /**
   * Stock is not returned here.
   *
   * It comes off when an order is placed, not when a basket is filled, so an
   * abandoned basket is holding nothing. Returning it would invent stock that
   * was never taken — the mistake that has a shop selling eleven of ten.
   */
  const stockReturned = 0;

  await db.delete(shopCheckoutLines).where(
    inArray(
      shopCheckoutLines.checkoutId,
      stale.map((row) => row.id),
    ),
  );
  await db.delete(shopCheckouts).where(
    inArray(
      shopCheckouts.id,
      stale.map((row) => row.id),
    ),
  );

  return { removed: stale.length, stockReturned };
}
