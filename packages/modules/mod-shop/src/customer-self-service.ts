import { and, db, desc, eq, inArray, or, schema, sql } from "@sentrello/db";
import { asWholeNumber } from "@sentrello/db/request-values";
import {
  anchorFrom,
  cancellation,
  type Interval,
  inTrial,
  nextRun,
} from "@sentrello/db/subscriptions";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import {
  hasService,
  type ModuleContext,
  moduleService,
  type RouteContext,
} from "@sentrello/module-sdk";
import { customerFrom, gateFor } from "./customer-accounts";
import { shopOrderLines, shopOrders } from "./schema-sales";
import {
  SUBSCRIPTIONS_SERVICE,
  type SubscriptionsApi,
} from "./subscriptions-api";

/**
 * What a customer can see and change about their own dealings with this shop.
 *
 * Every route here answers about **the person asking** and takes no id that
 * could belong to anybody else. That is not a convention, it is the whole
 * security model: there is no route to get wrong, because there is no route
 * that could name somebody else's order in the first place.
 *
 * A subscription is the reason accounts exist at all. A shop selling a
 * recurring charge that nobody can cancel without ringing up is a shop selling
 * something people are right to be wary of.
 */

const NOT_SIGNED_IN = { error: "sign in first" } as const;

/**
 * A customer's own orders: the address **as well as** the contact, not one or
 * the other.
 *
 * Signing up mints a contact, so the either/or this used to be meant the email
 * arm never ran for anybody who had an account — which is everybody asking. A
 * customer who bought as a guest and then made an account was shown nothing,
 * which is precisely what the arm was written to prevent.
 *
 * The address is folded on both sides. `shopCustomers.email` is lowercased
 * when the account is made and `shopOrders.email` is whatever the buyer typed
 * at checkout, so `=` between them hid every order placed with a capital in
 * it — from the one person entitled to see it.
 *
 * A function rather than a block inside the route so the matching can be
 * tested without a signed-in session; the filter that used to re-check the
 * same thing in JavaScript, case-sensitively, is gone with it.
 *
 * Known limit: the newest fifty. A customer past that reaches an older order
 * by the link in its confirmation email, not from this list; paging is the
 * upgrade when somebody's history is long enough to want it.
 */
export async function ordersFor(
  orgId: string,
  customer: { contactId: string | null; email: string },
) {
  const byEmail = sql`lower(${shopOrders.email}) = lower(${customer.email})`;
  return db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.organizationId, orgId),
        customer.contactId
          ? or(eq(shopOrders.contactId, customer.contactId), byEmail)
          : byEmail,
      ),
    )
    .orderBy(desc(shopOrders.placedAt))
    .limit(50);
}

export function registerCustomerSelfService(ctx: ModuleContext) {
  /** What this customer has bought. Theirs, by their own contact. */
  ctx.app.get("/api/shop/account/orders", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();
    const customer = await customerFrom(c, allowed.orgId);
    if (!customer) return c.json(NOT_SIGNED_IN, 401, allowed.headers);

    // An address nobody has proved is not a key to the orders placed with it.
    const mine = customer.confirmed
      ? await ordersFor(allowed.orgId, customer)
      : [];

    // Every order's lines, not the newest one's. Keyed on `mine[0]` and then
    // filtered per order, this returned the contents of the most recent order
    // and an empty basket for every older one.
    const lines = mine.length
      ? await db
          .select()
          .from(shopOrderLines)
          .where(
            inArray(
              shopOrderLines.orderId,
              mine.map((o) => o.id),
            ),
          )
      : [];

    return c.json(
      {
        orders: mine.map((o) => ({
          number: o.number,
          token: o.token,
          status: o.status,
          fulfillmentStatus: o.fulfillmentStatus,
          totalCents: o.totalCents,
          currency: o.currency,
          placedAt: o.placedAt,
          paidAt: o.paidAt,
          lines: lines
            .filter((l) => l.orderId === o.id)
            .map((l) => ({ name: l.name, quantity: l.quantity })),
        })),
      },
      200,
      allowed.headers,
    );
  });

  /** What this customer is paying for every month, and what they can do to it. */
  ctx.app.get("/api/shop/account/subscriptions", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();
    const customer = await customerFrom(c, allowed.orgId);
    if (!customer) return c.json(NOT_SIGNED_IN, 401, allowed.headers);
    if (!customer.contactId) {
      return c.json({ subscriptions: [] }, 200, allowed.headers);
    }

    const rows = await db
      .select()
      .from(schema.recurringProfiles)
      .where(
        and(
          eq(schema.recurringProfiles.organizationId, allowed.orgId),
          eq(schema.recurringProfiles.contactId, customer.contactId),
          eq(schema.recurringProfiles.kind, "subscription"),
        ),
      )
      .orderBy(desc(schema.recurringProfiles.nextRunAt));

    return c.json(
      {
        subscriptions: rows.map((s) => ({
          id: s.id,
          name: s.name,
          status: s.status,
          interval: s.interval,
          intervalCount: s.intervalCount,
          quantity: s.quantity,
          unitPriceCents: s.unitPriceCents,
          currency: s.currency,
          nextRunAt: s.nextRunAt,
          cancelAt: s.cancelAt,
          trialEndsAt: s.trialEndsAt,
        })),
      },
      200,
      allowed.headers,
    );
  });

  /**
   * Pausing, restarting or cancelling one's own subscription.
   *
   * The id is taken from the address and then checked against the person
   * asking, which is the one place this could go wrong — so it is checked in
   * the same query that fetches the row rather than afterwards.
   *
   * What cancelling *means* comes from the platform's own rule, shared with the
   * module that raises the invoices. Two answers to "when does this stop being
   * charged" would eventually disagree about somebody's money.
   */
  ctx.app.post(
    "/api/shop/account/subscriptions/:id",
    async (c: RouteContext) => {
      const allowed = await gateFor(c);
      if (!allowed) return c.notFound();
      const customer = await customerFrom(c, allowed.orgId);
      if (!customer?.contactId) {
        return c.json(NOT_SIGNED_IN, 401, allowed.headers);
      }

      const [subscription] = await db
        .select()
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.id, c.req.param("id") ?? ""),
            eq(schema.recurringProfiles.organizationId, allowed.orgId),
            // Theirs. Not checked afterwards, where an early return could skip
            // it — part of finding the row at all.
            eq(schema.recurringProfiles.contactId, customer.contactId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .limit(1);
      if (!subscription) {
        return c.json({ error: "not found" }, 404, allowed.headers);
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        action?: unknown;
        quantity?: unknown;
        expectTotalCents?: unknown;
      };
      const action = asText(body.action, "action");
      const now = new Date();

      if (action === "pause" || action === "resume" || action === "cancel") {
        /*
         * The same setting the business's own screen and the subscriber's
         * portal link obey. Without the Subscriptions module there is no such
         * setting and nothing that would bill the subscription anyway, so the
         * answer is the setting's own default: off.
         */
        if (
          action === "pause" &&
          !(
            hasService(SUBSCRIPTIONS_SERVICE) &&
            (await moduleService<SubscriptionsApi>(
              SUBSCRIPTIONS_SERVICE,
            ).pausingAllowed(allowed.orgId))
          )
        ) {
          return c.json(
            { error: "pausing is not available" },
            409,
            allowed.headers,
          );
        }

        /*
         * Read again and written under the lock the subscriber portal takes on
         * the same subscription, so the two doors take turns. Two presses a
         * moment apart — or one here and one on the portal link — both read
         * "paused" and both stepped `nextRunAt` forward; a pause landing
         * between a read and a resume's write was undone without anybody
         * seeing it.
         */
        const answer = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${subscription.id}))`,
          );
          const [current] = await tx
            .select()
            .from(schema.recurringProfiles)
            .where(
              and(
                eq(schema.recurringProfiles.id, subscription.id),
                eq(schema.recurringProfiles.organizationId, allowed.orgId),
              ),
            )
            .limit(1);
          if (!current) {
            return { body: { error: "not found" }, status: 404 as const };
          }
          const write = (patch: Partial<typeof current>) =>
            tx
              .update(schema.recurringProfiles)
              .set(patch)
              .where(
                and(
                  eq(schema.recurringProfiles.id, current.id),
                  eq(schema.recurringProfiles.organizationId, allowed.orgId),
                ),
              );

          if (action === "pause") {
            if (current.status === "cancelled") {
              return {
                body: { error: "that subscription has already ended" },
                status: 409 as const,
              };
            }
            // Only something running can be paused: a subscription parked
            // unpaid, or past its end date, came back on by pause then resume.
            if (
              current.status !== "paused" &&
              (!current.active ||
                !["active", "trialing", "past_due"].includes(current.status))
            ) {
              return {
                body: { error: "that subscription is not running" },
                status: 409 as const,
              };
            }
            if (current.status !== "paused") {
              await write({ status: "paused", active: false });
            }
            return {
              body: { ok: true, status: "paused" },
              status: 200 as const,
            };
          }

          if (action === "resume") {
            if (current.status !== "paused") {
              return {
                body: { error: "that subscription is not paused" },
                status: 409 as const,
              };
            }
            /*
             * The next charge moves forward to the future.
             *
             * A subscription paused for three months would otherwise raise
             * three invoices the moment it restarted, for months in which the
             * customer had nothing — the shape of mistake that reaches a card
             * statement before anybody notices.
             *
             * Stepped with the platform's own schedule arithmetic, not by
             * adding months. The first version of this added months whatever
             * the interval was, so a weekly subscription jumped a month and a
             * yearly one moved by a twelfth of what it should. It also clamps:
             * a subscription billed on the 31st stays on the 31st rather than
             * sliding into the next month and moving somebody's billing day
             * for ever.
             */
            let next = new Date(current.nextRunAt);
            while (next <= now) {
              next = nextRun(
                next,
                current.interval as Interval,
                current.intervalCount,
                anchorFrom(current.anchorDay),
              );
            }
            // Back into a trial that has not ended, by the portal's own rule,
            // so the run does not bill a month the trial still covers.
            const status = inTrial(
              current.trialEndsAt,
              now,
              await timezoneFor(allowed.orgId),
            )
              ? "trialing"
              : "active";
            await write({ status, active: true, nextRunAt: next });
            return { body: { ok: true, status }, status: 200 as const };
          }

          /*
           * At the end of the period they have already paid for, always.
           *
           * A business cancelling on somebody's behalf may choose to stop
           * immediately; a customer cancelling their own gets the time they
           * have bought. Refunding is a conversation, not a button.
           */
          if (current.status === "cancelled") {
            return {
              body: { error: "that subscription has already ended" },
              status: 409 as const,
            };
          }
          if (current.cancelAt) {
            return {
              body: {
                ok: true,
                status: "cancelling",
                endsAt: current.cancelAt,
              },
              status: 200 as const,
            };
          }
          const decided = cancellation(now, current.nextRunAt, false);
          await write({
            cancelAt: decided.cancelAt,
            cancelledAt: decided.cancelledAt,
          });
          return {
            body: { ok: true, status: "cancelling", endsAt: decided.cancelAt },
            status: 200 as const,
          };
        });
        return c.json(answer.body, answer.status, allowed.headers);
      }

      /**
       * Changing how many seats they pay for — quoted first, always.
       *
       * This used to write the column and answer `ok`. A seat count is a
       * price: a customer moving from two to twenty changed what their card
       * would be charged, with no figure shown, no proration, and none of the
       * policy the business chose about mid-period changes. The module that
       * sells subscriptions had built exactly that machinery — a read-only
       * quote, a stale-quote refusal, a claim that survives a double-clicked
       * confirm — and this door walked past it.
       *
       * So it asks. `quote` shows what would happen and writes nothing;
       * `quantity` sends back the total the customer was shown and is refused
       * if the answer has moved since.
       */
      if (action === "quote" || action === "quantity") {
        const quantity = asWholeNumber(body.quantity, "quantity");
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
          return c.json({ error: "how many?" }, 400, allowed.headers);
        }

        /*
         * Without that module there is nothing to quote and nothing that
         * could charge a card: no proration policy, no card on file, no
         * collection. The new count lands on the next invoice, which is what
         * the platform's default policy says happens anyway — and the
         * customer sees the figure on that invoice before paying it.
         */
        if (!hasService(SUBSCRIPTIONS_SERVICE)) {
          if (action === "quote") {
            return c.json({ quote: null }, 200, allowed.headers);
          }
          await db
            .update(schema.recurringProfiles)
            .set({ quantity })
            .where(
              and(
                eq(schema.recurringProfiles.id, subscription.id),
                eq(schema.recurringProfiles.organizationId, allowed.orgId),
              ),
            );
          return c.json({ ok: true, quantity }, 200, allowed.headers);
        }

        const subscriptions = moduleService<SubscriptionsApi>(
          SUBSCRIPTIONS_SERVICE,
        );
        if (action === "quote") {
          const quoted = await subscriptions.quoteTerms(
            allowed.orgId,
            subscription,
            { quantity },
          );
          if ("error" in quoted) {
            return c.json(
              { error: quoted.error },
              quoted.status,
              allowed.headers,
            );
          }
          return c.json({ quote: quoted.quote }, 200, allowed.headers);
        }

        const changed = await subscriptions.changeTerms(
          allowed.orgId,
          subscription,
          { quantity, expectTotalCents: body.expectTotalCents },
        );
        if ("error" in changed) {
          return c.json(
            { error: changed.error, quote: changed.quote ?? null },
            changed.status,
            allowed.headers,
          );
        }
        return c.json(
          {
            ok: true,
            quantity,
            quote: changed.quote,
            applied: changed.applied,
          },
          200,
          allowed.headers,
        );
      }

      return c.json(
        { error: "pause, resume, cancel, quote or quantity" },
        400,
        allowed.headers,
      );
    },
  );
}
