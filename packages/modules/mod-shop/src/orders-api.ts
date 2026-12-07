import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  ilike,
  lt,
  lte,
  or,
  sql,
} from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import {
  asFlag,
  asIdOrNothing,
  asList,
  asWholeNumber,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { momentAt, timezoneFor } from "@sentrello/db/timezone";
import {
  type ModuleContext,
  originAllowed,
  type PaymentProvider,
  type RouteContext,
} from "@sentrello/module-sdk";
import { checkoutByToken } from "./checkout";
import { asTotal, withSeat } from "./helpers";
import {
  applyPaymentEvent,
  applyPaymentEventSeated,
  closeCheckout,
  fulfil,
  NOT_OURS,
  note,
  placeOrder,
  releaseStock,
  type ShopPaymentEvent,
} from "./orders";
import { activeAccount, providerFrom, sessionForIntent } from "./payments";
import { limited, openShop, publicShop } from "./public-shop";
import {
  shopFulfillments,
  shopOrderEvents,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";
import { settingsFor } from "./settings";
import { TAKEN_IN_BASE } from "./summary";

/**
 * Paying for a basket, hearing back from the processor, and everything a
 * business does to an order afterwards.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where the payment processor sends a buyer back to.
 *
 * A business's own website answers `/orders/:token` and `/cart` however it
 * likes — that is its site. This instance's own storefront does not: its
 * pages are under `/shop`, and sending a buyer to `/orders/:token` lands them
 * on the application, which asks them to sign in.
 *
 * Found by paying for something on the demo. The card went through, the order
 * was marked paid, and the buyer was shown a login page: everything worked
 * except the last thing they see, which is the only part they judge it by.
 *
 * Its own function because the only check on it was a test reading this file
 * for the strings it contains — an assertion that cannot fail for a wrong
 * answer, only for a rewrite.
 */
/**
 * Where a checkout sends its buyer back to: the site it began on when the
 * shop has listed that site, and otherwise this instance's own address.
 *
 * The origin is stored from the request that opened the basket, and it took
 * the request's own Host as "ours" too. Anybody could open a basket with
 * `Host: evil.example` and an Origin to match, hand the checkout to somebody
 * else, and the processor sent that buyer to evil.example once they had
 * paid. Found 13 October 2026.
 */
export function returnAddress(
  origin: string | null,
  allowedOrigins: string[],
): string {
  const ours = baseUrl();
  if (!origin) return ours;
  const decision = originAllowed(origin, allowedOrigins, "write", ours);
  // Our own pages come back to the configured address, whatever they named.
  if (!decision.allowed || origin === new URL(ours).origin) return ours;
  return origin;
}

export function storefrontPages(
  returnTo: string,
  ours: string | string[],
  hostedStorefront: boolean,
): string {
  /*
   * Only pages that are ours get the prefix. Adding `/shop` to somebody else's
   * website invents a page that does not exist.
   *
   * A customer who bought from the hosted shop at an address other than the
   * configured one was once sent to `/orders/…`, which is not a shop route, so
   * the application caught it and showed them a dashboard. `returnAddress`
   * now hands back the configured address for any page of ours, so the one
   * string here is the whole of the comparison.
   */
  const addresses = Array.isArray(ours) ? ours : [ours];
  return hostedStorefront && addresses.includes(returnTo)
    ? `${returnTo}/shop`
    : returnTo;
}

export function registerOrdersApi(ctx: ModuleContext) {
  /**
   * Pay for a basket.
   *
   * The order is written first, unpaid, and only then is the buyer sent to the
   * processor. An order with no payment is a far better failure than a payment
   * with no order — the first is a row somebody can look at, the second is a
   * customer who has been charged and has nothing.
   */
  ctx.app.post(
    "/api/shop/storefront/checkout/:token/pay",
    async (c: RouteContext) => {
      /*
       * `openShop`, not `publicShop`: a shop that is shut takes no money.
       *
       * This read the resolver that keeps a *receipt* opening after the shop is
       * put away — right for a page that belongs to the buyer, wrong for the one
       * that charges them. So a buyer holding a checkout token, a tab left open
       * or a link saved, could still pay after the owner switched the module off,
       * and the order arrived in the one place they had just stopped being able to
       * see. `openShop`'s own comment says browsing, the basket and the checkout
       * all go through it; paying is the checkout's last step and it did not.
       */
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();

      /*
       * The limit the browsing and basket routes had and this one did not.
       *
       * They live in `storefront-api.ts`, which held the limiter privately, so
       * it reached half the storefront. This is the other half — and the
       * expensive half: taking a payment writes an order and then calls the
       * processor, which is the most costly thing an unauthenticated caller
       * can ask of this instance. One counter for every public route now, in
       * `public-shop.ts` beside the gate.
       */
      if (limited(c)) {
        return c.json({ error: "too many attempts" }, 429, allowed.headers);
      }

      const checkout = await checkoutByToken(
        allowed.orgId,
        c.req.param("token") ?? "",
      );
      if (!checkout) return c.notFound();

      const account = await activeAccount(allowed.orgId);
      if (!account) {
        return c.json(
          { error: "this shop is not taking payments yet" },
          503,
          allowed.headers,
        );
      }

      /*
       * Where the money is taken.
       *
       * `inPage` asks for the payment to happen on the website the buyer is
       * already on: the processor's own card fields go into that page, and
       * nobody is sent anywhere. The redirect is what happens otherwise, and
       * stays the answer when a processor has no such flow — and when an
       * instance is not reachable from a buyer's browser at all, where a
       * redirect is the only thing that can work.
       */
      const body = (await c.req.json().catch(() => ({}))) as {
        inPage?: unknown;
      };
      const inPage = asFlag(body.inPage, "inPage", false);

      const placed = await placeOrder(checkout);
      if ("error" in placed) {
        return c.json({ error: placed.error }, 409, allowed.headers);
      }

      const settings = await settingsFor(allowed.orgId);
      // Back to the storefront that sent them, when it is one the shop listed.
      const pages = storefrontPages(
        returnAddress(checkout.origin, settings.allowedOrigins),
        baseUrl(),
        settings.hostedStorefront,
      );

      let provider: PaymentProvider;
      try {
        provider = providerFrom(account);
      } catch (err) {
        await releaseStock(placed.order);
        await db.delete(shopOrders).where(eq(shopOrders.id, placed.order.id));
        return c.json(
          {
            error: "this shop's payment settings are not readable",
            detail: (err as Error).message,
          },
          503,
          allowed.headers,
        );
      }

      if (inPage && provider.startOnSite) {
        try {
          const started = await provider.startOnSite({
            orderId: placed.order.id,
            orderNumber: placed.order.number,
            amountCents: placed.order.totalCents,
            currency: placed.order.currency,
            description: `${settings.name ?? "Order"} ${placed.order.number}`,
            customerEmail: placed.order.email,
            // Unused by a payment taken in the page, and passed anyway: the
            // request is one shape, and a provider that needs them for its own
            // flow should not be handed a half-filled one.
            successUrl: `${pages}/orders/${placed.order.token}?paid=1`,
            cancelUrl: `${pages}/cart`,
          });

          await db
            .update(shopOrders)
            .set({
              provider: account.provider,
              providerReference: started.reference,
              testMode: account.mode === "test",
            })
            .where(eq(shopOrders.id, placed.order.id));

          /*
           * The basket stays open, deliberately, and this is the difference
           * between the two flows.
           *
           * A redirect takes somebody to another website, and closing the basket
           * as they go is right — they are not coming back to it. In the page
           * they have not gone anywhere: they can look at the card fields, think
           * better of it, and press back to the shop. Closing the basket there
           * would empty it under them while the order sat pending holding the
           * stock, and the only thing they could do is start again.
           *
           * Pressing Pay a second time is safe: placing an order cancels any
           * unpaid one this basket already has, so there is never a second
           * order claiming the same goods.
           *
           * The basket is cleared by the page once the payment is actually
           * made, which is the moment it stops being a basket.
           */

          return c.json(
            {
              clientSecret: started.clientSecret,
              publicKey: started.publicKey,
              orderNumber: placed.order.number,
              orderToken: placed.order.token,
              // Where to go once the processor says the payment is made. The
              // page is the shop's own, so the site does not have to build it.
              returnUrl: `${pages}/orders/${placed.order.token}?paid=1`,
            },
            201,
            allowed.headers,
          );
        } catch (err) {
          // The same care as the redirect below: put the stock back and take
          // the order away rather than leaving a pending row nobody will pay.
          await releaseStock(placed.order);
          await db
            .delete(shopOrderLines)
            .where(eq(shopOrderLines.orderId, placed.order.id));
          await db
            .delete(shopOrderEvents)
            .where(eq(shopOrderEvents.orderId, placed.order.id));
          await db.delete(shopOrders).where(eq(shopOrders.id, placed.order.id));
          return c.json(
            { error: `could not start the payment: ${(err as Error).message}` },
            502,
            allowed.headers,
          );
        }
      }

      try {
        const hosted = await provider.createCheckout({
          orderId: placed.order.id,
          orderNumber: placed.order.number,
          amountCents: placed.order.totalCents,
          currency: placed.order.currency,
          description: `${settings.name ?? "Order"} ${placed.order.number}`,
          customerEmail: placed.order.email,
          successUrl: `${pages}/orders/${placed.order.token}?paid=1`,
          cancelUrl: `${pages}/cart`,
        });

        await db
          .update(shopOrders)
          .set({
            provider: account.provider,
            providerReference: hosted.reference,
            testMode: account.mode === "test",
          })
          .where(eq(shopOrders.id, placed.order.id));
        await closeCheckout(checkout);

        return c.json(
          {
            url: hosted.url,
            orderNumber: placed.order.number,
            orderToken: placed.order.token,
          },
          201,
          allowed.headers,
        );
      } catch (err) {
        // The processor refused. Put the stock back and take the order away
        // rather than leaving a pending row nobody will ever pay.
        await releaseStock(placed.order);
        await db
          .delete(shopOrderLines)
          .where(eq(shopOrderLines.orderId, placed.order.id));
        await db
          .delete(shopOrderEvents)
          .where(eq(shopOrderEvents.orderId, placed.order.id));
        await db.delete(shopOrders).where(eq(shopOrders.id, placed.order.id));
        return c.json(
          { error: `could not start the payment: ${(err as Error).message}` },
          502,
          allowed.headers,
        );
      }
    },
  );

  /**
   * The shop's ear on the platform's payment endpoint.
   *
   * This was a route of its own — `/api/shop/webhook/:provider` — and that was
   * the defect. Connecting a processor registered exactly one address with it,
   * and the one it knew how to name was this. So an invoice paid by card
   * arrived here, at a handler that did not recognise it, answered 200 and
   * dropped it: the money moved, the invoice stayed open, and the customer was
   * chased for a bill they had already settled.
   *
   * The address belongs to the platform now. The shop declares that it listens,
   * the same way it declares nav and widgets, and Core offers it every verified
   * event. The route is gone rather than left beside this: two doors where a
   * processor is told about one is how an event goes missing.
   *
   * A webhook is still the only thing that marks an order paid — a buyer
   * returning to a success page proves they came back from a payment page, not
   * that money moved.
   */
  ctx.registerPaymentWebhook?.({
    handle: async ({ provider: name, organizationId, raw }) => {
      const account = await activeAccount(organizationId);
      // Not the processor this shop is using. Somebody else's connection, or
      // an old one still registered; either way there is nothing here to match
      // the event against.
      if (!account || account.provider !== name) return false;

      const provider = providerFrom(account);
      let event: ShopPaymentEvent | null;
      try {
        event = provider.parseEvent(raw);
      } catch {
        return false;
      }
      if (!event) return false;

      /*
       * Heard, so a refund or a failure is checked with the processor before it
       * moves anything — see `ShopPaymentEvent.heard`. A payment already was:
       * `confirmPaid` asks about the order's own stored payment.
       */
      event = { ...event, heard: true } satisfies ShopPaymentEvent;

      /*
       * Claimed only when the payment's reference names an order of ours.
       *
       * `payment_intent.succeeded` is what an invoice paid by card sends too,
       * so the event type cannot decide this. Answering true for everything
       * would be the original bug pointed the other way: the shop swallowing
       * an invoice payment, the platform recording it as handled, and nobody
       * telling the business the invoice is settled.
       *
       * Anything this throws goes back to the platform unhandled on purpose.
       * It takes the event's record away again, so the processor's retry is a
       * real delivery rather than one deduplicated against a failure.
       */
      let result = await applyPaymentEvent(organizationId, event, provider);
      /*
       * A refund made at the processor names the payment intent, and an order
       * paid on the processor's own page stores its checkout session — so the
       * refund found nothing and was dropped as somebody else's. One hop, asked
       * of the processor with this business's key, finds the session.
       */
      if (result.reason === NOT_OURS && event.status === "refunded") {
        const session = await sessionForIntent(account, event.reference);
        if (session) {
          result = await applyPaymentEvent(
            organizationId,
            { ...event, reference: session },
            provider,
          );
        }
      }
      return result.reason !== NOT_OURS;
    },
  });

  /** A buyer's own order, by the token they were given. No account anywhere. */
  ctx.app.get("/api/shop/storefront/orders/:token", async (c: RouteContext) => {
    const allowed = await publicShop(c);
    if (!allowed) return c.notFound();

    // The token is the whole credential here, so guessing is the attack and a
    // limit is the answer to it.
    if (limited(c)) {
      return c.json({ error: "too many attempts" }, 429, allowed.headers);
    }

    const [order] = await db
      .select()
      .from(shopOrders)
      .where(
        and(
          eq(shopOrders.organizationId, allowed.orgId),
          eq(shopOrders.token, c.req.param("token") ?? ""),
        ),
      )
      .limit(1);
    /*
     * A not-found that the site asking can actually read.
     *
     * `c.notFound()` sends no CORS headers, so a browser on the shop's own
     * website does not see a 404 — it sees the request blocked, reports a CORS
     * error, and the site cannot tell "no such order" from "the shop is down".
     * A customer mistyping one character in a link they were emailed lands
     * exactly here, and the two need different things said to them.
     */
    if (!order) {
      return c.json({ error: "not found" }, 404, allowed.headers);
    }

    const lines = await db
      .select()
      .from(shopOrderLines)
      .where(eq(shopOrderLines.orderId, order.id));
    const parcels = await db
      .select()
      .from(shopFulfillments)
      .where(eq(shopFulfillments.orderId, order.id));

    return c.json(
      {
        order: {
          number: order.number,
          status: order.status,
          fulfillmentStatus: order.fulfillmentStatus,
          currency: order.currency,
          subtotalCents: order.subtotalCents,
          shippingCents: order.shippingCents,
          discountCents: order.discountCents,
          taxCents: order.taxCents,
          totalCents: order.totalCents,
          placedAt: order.placedAt,
          paidAt: order.paidAt,
          shippingName: order.shippingName,
          shippingAddress: order.shippingAddress,
          lines: lines.map((l) => ({
            name: l.name,
            quantity: l.quantity,
            unitPriceCents: l.unitPriceCents,
          })),
          tracking: parcels
            .filter((p) => p.trackingNumber)
            .map((p) => ({
              carrier: p.carrier,
              number: p.trackingNumber,
              url: p.trackingUrl,
            })),
        },
      },
      200,
      allowed.headers,
    );
  });

  // --- the business's own view ----------------------------------------------

  ctx.app.get(
    "/api/shop/orders",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /**
       * A page of orders, searched and filtered where the data is.
       *
       * It was the most recent two hundred and nothing else, so a shop looking
       * for an order from March could not reach it at all — and the figures
       * across the top were the figures for those two hundred rather than for
       * the shop.
       */
      const q = (c.req.query("q") ?? "").trim();
      const status = c.req.query("status") ?? "";
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * How the page is ordered. An allow-list, the same shape as the
       * catalogue's: anything not on it falls back to the default rather than
       * being interpolated into an order-by, which is a query somebody else
       * gets to write.
       */
      const direction = c.req.query("order") === "asc" ? asc : desc;
      const sortFields = {
        placedAt: direction(shopOrders.placedAt),
        number: direction(shopOrders.number),
        customerName: direction(shopOrders.customerName),
        totalCents: direction(shopOrders.totalCents),
        status: direction(shopOrders.status),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "placedAt";
      // A day each, as the chart names them: `2026-09-01`. Anything else is
      // ignored rather than guessed at — a half-parsed range is a list that is
      // quietly wrong rather than plainly empty.
      const day = /^\d{4}-\d{2}-\d{2}$/;
      const askedFrom = c.req.query("from") ?? "";
      const askedTo = c.req.query("to") ?? "";
      const from = day.test(askedFrom) ? askedFrom : "";
      const to = day.test(askedTo) ? askedTo : "";
      const zone = from || to ? await timezoneFor(orgId) : null;
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.placedAt;

      const where = and(
        eq(shopOrders.organizationId, orgId),
        q
          ? or(
              ilike(shopOrders.number, `%${q}%`),
              ilike(shopOrders.customerName, `%${q}%`),
              ilike(shopOrders.email, `%${q}%`),
            )
          : undefined,
        status === "awaiting"
          ? and(
              eq(shopOrders.status, "paid"),
              sql`${shopOrders.fulfillmentStatus} <> 'fulfilled'`,
            )
          : status
            ? eq(shopOrders.status, status)
            : undefined,
        /*
         * "What did September come to", which the shop's own chart has shown
         * for months with no way to see the orders behind a bar.
         *
         * `placedAt` is an instant, so a bare `to` of `2026-09-30` is midnight
         * and would hide everything sold on the last day the range names — the
         * mistake the invoicing export made and has a comment about. And the
         * day is the business's: it was read as midnight to 23:59:59.999 UTC,
         * which for a shop in New York is eight in the evening to eight in the
         * evening. Each day now opens at its own midnight in the organization's
         * zone and runs to the next.
         */
        from ? gte(shopOrders.placedAt, dayBegins(from, zone)) : undefined,
        to ? lt(shopOrders.placedAt, dayBegins(to, zone, 1)) : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(shopOrders)
        .where(where);

      const rows = await db
        .select()
        .from(shopOrders)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(shopOrders.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      /**
       * The figures across the top, for the whole shop rather than the page.
       *
       * Test orders are left out: a sandbox sale in the takings is a number
       * somebody will read to their accountant.
       */
      const [totals] = await db
        .select({
          paidCount: sql<number>`count(*) filter (
            where ${shopOrders.status} in ('paid', 'fulfilled')
          )::int`,
          paidCents: sql<number>`coalesce(sum(
            case when ${shopOrders.status} in ('paid', 'fulfilled')
              then ${TAKEN_IN_BASE} else 0 end
          ), 0)::bigint`.mapWith(asTotal),
          awaiting: sql<number>`count(*) filter (
            where ${shopOrders.status} = 'paid'
              and ${shopOrders.fulfillmentStatus} <> 'fulfilled'
          )::int`,
        })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, orgId),
            eq(shopOrders.testMode, false),
            // And a rehearsal, which was never a sale at all.
            eq(shopOrders.rehearsal, false),
          ),
        );

      return c.json({
        orders: rows,
        total: counted?.total ?? rows.length,
        page,
        perPage,
        totals: {
          paidCount: totals?.paidCount ?? 0,
          paidCents: totals?.paidCents ?? 0,
          awaiting: totals?.awaiting ?? 0,
        },
      });
    },
  );

  ctx.app.get(
    "/api/shop/orders/:id",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const [order] = await db
        .select()
        .from(shopOrders)
        .where(and(eq(shopOrders.id, id), eq(shopOrders.organizationId, orgId)))
        .limit(1);
      if (!order) return c.json({ error: "not found" }, 404);

      return c.json({
        order,
        /*
         * Which way the shop quotes, so the summary can add up. The stored
         * subtotal is net of tax and the stored line prices are not, in a
         * shop quoting gross — a screen that does not know which it is
         * looking at cannot lay out a total that reconciles.
         */
        pricesIncludeTax: (await settingsFor(orgId)).pricesIncludeTax,
        lines: await db
          .select()
          .from(shopOrderLines)
          .where(eq(shopOrderLines.orderId, order.id)),
        fulfillments: await db
          .select()
          .from(shopFulfillments)
          .where(eq(shopFulfillments.orderId, order.id)),
        events: await db
          .select()
          .from(shopOrderEvents)
          .where(eq(shopOrderEvents.orderId, order.id))
          .orderBy(desc(shopOrderEvents.createdAt)),
      });
    },
  );

  /** Sending some or all of an order, with tracking if there is any. */
  ctx.app.post(
    "/api/shop/orders/:id/fulfillments",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // Absent is every line; anything else is a list of lines, each read or
      // refused by name: `Number([])` was a quantity of 0, and a list that
      // was not one was taken as "every line".
      const named =
        body.lines === undefined || body.lines === null
          ? undefined
          : asList(body.lines, "lines")
              .map((raw, i) => {
                if (typeof raw !== "object" || raw === null) {
                  throw new RequestFieldError(
                    `lines[${i}]`,
                    `lines[${i}] has to be a line and a quantity`,
                  );
                }
                const l = raw as { lineId?: unknown; quantity?: unknown };
                return {
                  lineId: asIdOrNothing(l.lineId, `lines[${i}].lineId`) ?? "",
                  quantity: asWholeNumber(
                    l.quantity,
                    `lines[${i}].quantity`,
                    0,
                  ),
                };
              })
              .filter((l) => l.lineId);

      const done = await fulfil(orgId, id, {
        lines: named,
        carrier: asText(body.carrier, "carrier"),
        trackingNumber: asText(body.trackingNumber, "trackingNumber"),
        trackingUrl: asText(body.trackingUrl, "trackingUrl"),
        userId: session.user.id,
      });
      if ("error" in done) return c.json({ error: done.error }, done.status);

      return c.json(done, 201);
    },
  );

  /**
   * Sending money back.
   *
   * Done through the processor rather than recorded here and forgotten: a
   * refund that exists only in this database is a customer who was told they
   * were refunded and was not.
   */
  ctx.app.post(
    "/api/shop/orders/:id/refund",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      /*
       * One refund at a time per order, from the read to the books.
       *
       * What is left to refund is read here and the processor is asked
       * afterwards, so ten presses of the button all read the whole sale as
       * refundable and all ten went to the processor. The books were right —
       * the event path caps a refund at what is left — and the processor was
       * sent ten refunds anyway. Found 10 October 2026 by pressing it ten
       * times at once. Its own key: the event path below takes the order's.
       */
      return withSeat(() =>
        db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`shop-refund:${id}`}))`,
          );

          const [order] = await db
            .select()
            .from(shopOrders)
            .where(
              and(eq(shopOrders.id, id), eq(shopOrders.organizationId, orgId)),
            )
            .limit(1);
          if (!order) return c.json({ error: "not found" }, 404);
          if (order.paidCents <= 0) {
            return c.json({ error: "nothing has been paid" }, 409);
          }

          const body = (await c.req.json().catch(() => ({}))) as {
            amountCents?: unknown;
          };
          const remaining = order.paidCents - order.refundedCents;
          const amount = asWholeNumber(
            body.amountCents,
            "amountCents",
            remaining,
          );
          if (amount <= 0 || amount > remaining) {
            return c.json(
              { error: `a refund must be between 1 and ${remaining} cents` },
              400,
            );
          }

          // No processor took it — a till sale, settled in the till's own books —
          // so there is nothing here to send a refund through. It used to be told
          // its connection was "no longer used", about a connection it never had.
          if (!order.provider) {
            return c.json(
              {
                error:
                  "this order was not paid through a payment processor. A sale rung up at the till is refunded from the till.",
              },
              409,
            );
          }

          const account = await activeAccount(orgId);
          if (!account || account.provider !== order.provider) {
            return c.json(
              {
                error:
                  "that order was paid through a connection this shop is no longer using",
              },
              409,
            );
          }

          const provider = providerFrom(account);
          if (!provider.refund) {
            return c.json(
              { error: "that processor cannot refund from here" },
              400,
            );
          }

          // Named by what had been refunded before it: pressed again after a
          // timeout the books have not moved, so it is the same refund to the
          // processor; a second equal refund comes after the first is booked.
          const result = await provider.refund(
            order.providerReference ?? order.id,
            amount,
            order.currency,
            `shop-refund:${order.id}:${order.refundedCents}`,
          );
          if (!result.ok) {
            return c.json(
              { error: result.message ?? "the processor refused the refund" },
              502,
            );
          }

          // The books and the status follow the processor's answer, through the
          // same path a refund webhook takes — one place decides what a refund
          // means, and it is not this route. It is in this route's
          // transaction, so a booking that throws leaves the processor's refund
          // made and nothing booked here; the processor's own refund webhook
          // books it afterwards, through the same path.
          await applyPaymentEventSeated(
            orgId,
            {
              reference: order.providerReference ?? order.id,
              status: "refunded",
              eventId: `manual:${crypto.randomUUID()}`,
              amountCents: result.amountCents,
            },
            provider,
          );
          // In a savepoint of its own, so a history line that fails to write
          // cannot take the booked refund back with it.
          await db
            .transaction((t) =>
              note(
                order,
                "note",
                `Refund of ${(result.amountCents / 100).toFixed(2)} ${order.currency} sent`,
                session.user.id,
                t,
              ),
            )
            .catch((err) =>
              console.error(
                `[shop] refund of ${order.number} booked, its note not written`,
                err,
              ),
            );
          return c.json({ ok: true, amountCents: result.amountCents });
        }),
      );
    },
  );

  /** A note somebody in the business wrote about an order. */
  ctx.app.post(
    "/api/shop/orders/:id/notes",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const [order] = await db
        .select()
        .from(shopOrders)
        .where(and(eq(shopOrders.id, id), eq(shopOrders.organizationId, orgId)))
        .limit(1);
      if (!order) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as { body?: unknown };
      const text = asText(body.body, "body").trim();
      if (!text) return c.json({ error: "a note needs some words" }, 400);

      await note(order, "note", text.slice(0, 2000), session.user.id);
      return c.json({ ok: true }, 201);
    },
  );

  /** Cancelling an unpaid order, and putting its stock back. */
  ctx.app.post(
    "/api/shop/orders/:id/cancel",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const id = c.req.param("id");
      if (!id || !UUID.test(id)) return c.json({ error: "not found" }, 404);

      const [order] = await db
        .select()
        .from(shopOrders)
        .where(and(eq(shopOrders.id, id), eq(shopOrders.organizationId, orgId)))
        .limit(1);
      if (!order) return c.json({ error: "not found" }, 404);
      if (order.status !== "pending") {
        // A paid order is refunded, not cancelled. Cancelling one would leave
        // the money taken and the books saying a sale happened.
        return c.json(
          { error: "a paid order is refunded rather than canceled" },
          409,
        );
      }

      // Still pending at the moment of writing, not only when it was read: a
      // payment landing between the two was cancelled over, and its stock
      // released, with the sale already in the books. The release in the same
      // commit, as the sweep and the failed-payment path do it: a release that
      // failed after the claim left a cancelled order still holding its goods,
      // and nothing would ever let them go.
      const cancelled = await db.transaction(async (tx) => {
        const [claimed] = await tx
          .update(shopOrders)
          .set({ status: "cancelled", cancelledAt: new Date() })
          .where(
            and(
              eq(shopOrders.id, order.id),
              eq(shopOrders.organizationId, orgId),
              eq(shopOrders.status, "pending"),
            ),
          )
          .returning({ id: shopOrders.id });
        if (!claimed) return false;
        await releaseStock(order, tx);
        return true;
      });
      if (!cancelled) {
        return c.json(
          { error: "a paid order is refunded rather than canceled" },
          409,
        );
      }
      await note(order, "cancelled", "Canceled by the shop", session.user.id);
      return c.json({ ok: true });
    },
  );
}

/** The moment a `YYYY-MM-DD` day (plus `later` days) begins, where the business is. */
function dayBegins(day: string, zone: string | null, later = 0): Date {
  const [year, month, date] = day.split("-").map(Number);
  return momentAt(
    {
      year: year ?? 1970,
      month: month ?? 1,
      day: (date ?? 1) + later,
      hours: 0,
      minutes: 0,
    },
    zone,
  );
}
