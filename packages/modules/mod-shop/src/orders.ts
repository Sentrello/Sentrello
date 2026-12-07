import {
  afterCommit,
  and,
  type DbTx,
  db,
  desc,
  eq,
  gte,
  lt,
  ne,
  schema,
  sql,
} from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { contactHasEmail } from "@sentrello/db/crm";
import { postingsInBase, rateOn } from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  type LedgerTx,
  moneyAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { mulDivRound } from "@sentrello/db/money";
import { nextSequenceNumber } from "@sentrello/db/numbering";
import { businessIdentity, ensurePortalToken } from "@sentrello/db/portal";
import { fits } from "@sentrello/db/request-values";
import type { PlaceBasis } from "@sentrello/db/sale-place";
import { recordSalePlace } from "@sentrello/db/sale-place";
import {
  apportion,
  saleTaxesFor,
  splitCharge,
  taxAccountFor,
} from "@sentrello/db/tax-places";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import {
  orderDespatchedEmail,
  orderPaidEmail,
} from "@sentrello/email/templates";
import type { PaymentEvent, PaymentProvider } from "@sentrello/module-sdk";
import { returnStock, takeStock } from "./catalogue";
import {
  type Checkout,
  type CheckoutView,
  newToken,
  shippingFor,
  viewCheckout,
} from "./checkout";
import type { Executor } from "./executor";
import { withSeat } from "./helpers";
import { shipAllocated } from "./inventory";
import { activeAccount, providerFrom, refundedByProcessor } from "./payments";
import { shopVariants } from "./schema";
import {
  shopAppliedPaymentEvents,
  shopCheckouts,
  shopDiscounts,
  shopDownloads,
  shopFulfillments,
  shopOrderEvents,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";
import { settingsFor } from "./settings";

/**
 * Turning a basket into an order, and everything that happens to it after.
 *
 * The order is written before the buyer is sent to pay, unpaid. It is the
 * record the webhook will later find, and an order with no payment is a far
 * better failure than a payment with no order.
 */

export type Order = typeof shopOrders.$inferSelect;

/**
 * The next order number for this shop.
 *
 * Sequential and per shop, because "S-1042" is what a customer reads back over
 * the telephone and what a business searches for. The uuid stays the key.
 *
 * A locked counter, not "read the last row and add one". That is what this was,
 * and it was wrong twice over.
 *
 * It read the last order **by the date it was placed**, so any shop whose
 * orders were not created in date order handed out a number that already
 * existed: an import, a backfill, an order entered for yesterday — or simply
 * two sales in one afternoon whose recorded times run the other way round. A
 * demo with four months of trading hit it on its first real purchase, and what
 * the customer saw was "something went wrong".
 *
 * And two checkouts a moment apart both read the same last row, which is a
 * collision nobody can reproduce on request and everybody meets eventually.
 *
 * The counter starts from the highest number already used, so a shop that has
 * been trading since before this existed carries on from where it was rather
 * than starting again at one.
 */
/**
 * `tx` when there is already one open, which there is on the checkout path.
 *
 * This opened a transaction of its own unconditionally — a second
 * connection, holding a second transaction, taken while the caller's was
 * still open. Two connections per checkout against a pool of ten is five
 * simultaneous customers away from an instance that answers nothing; see
 * `Executor`. `DbTx` rather than an `Executor` because `nextSequenceNumber`
 * needs the real thing.
 */
async function nextNumber(
  orgId: string,
  prefix: string,
  tx?: DbTx,
): Promise<string> {
  const counted = (on: DbTx) =>
    nextSequenceNumber(
      on,
      orgId,
      "shop-order",
      (n) => `${prefix}-${n}`,
      async () => {
        const [highest] = await on
          .select({ number: shopOrders.number })
          .from(shopOrders)
          .where(eq(shopOrders.organizationId, orgId))
          .orderBy(
            desc(
              sql`nullif(regexp_replace(${shopOrders.number}, '\\D', '', 'g'), '')::bigint`,
            ),
          )
          .limit(1);
        const used = Number((highest?.number ?? "").replace(/^\D+/, ""));
        // 1000 so a shop's first order is not "S-1", which reads as a shop
        // nobody has ever bought anything from.
        return Number.isFinite(used) && used > 0 ? used : 999;
      },
    );
  // A transaction of its own only when there is none to join: the counter
  // and the row that uses the number have to commit together, or a failed
  // order burns a number and leaves a gap somebody's accountant asks about.
  return tx ? counted(tx) : db.transaction(counted);
}

export interface PlacedOrder {
  order: Order;
  view: CheckoutView;
  /**
   * The order lines just written, in the order the basket's lines were read.
   *
   * An order line is a copy of a basket line with a new id, and nothing on it
   * records which basket line it came from — the table has no position column
   * and its ids are random, so nobody downstream can pair the two up
   * afterwards. Anything that hangs its own rows off a basket line and then
   * has to find them again against the order needs this: the till's modifiers
   * and item notes did, and were silently missing from every receipt.
   */
  lines: { id: string; variantId: string; quantity: number }[];
}

/**
 * Lets go of whatever unpaid order this checkout still had.
 *
 * On the caller's connection, not one of its own. It is called from inside
 * the checkout's transaction and it used to write outside it — so a checkout
 * that failed after this point had already cancelled the earlier order and
 * released its stock, with nothing put in its place and no rollback able to
 * reach those writes. The read that prices the basket a line later is on the
 * same connection now, which is what lets it see the release.
 */
async function cancelPending(
  checkoutId: string,
  on: Executor = db,
): Promise<void> {
  const [previous] = await on
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.checkoutId, checkoutId),
        eq(shopOrders.status, "pending"),
      ),
    )
    .limit(1);
  if (!previous) return;
  // Claimed on the status before anything is released: a payment for the
  // earlier attempt can land between the read and this, and a paid order is
  // not one to cancel over.
  const [claimed] = await on
    .update(shopOrders)
    .set({ status: "cancelled", cancelledAt: new Date() })
    .where(
      and(eq(shopOrders.id, previous.id), eq(shopOrders.status, "pending")),
    )
    .returning({ id: shopOrders.id });
  if (!claimed) return;
  await releaseStock(previous, on);
  await note(
    previous,
    "cancelled",
    "Replaced by a later attempt to pay",
    null,
    on,
  );
}

/**
 * Places the order, taking stock as it goes.
 *
 * Stock comes off now, before the customer is sent to pay. The alternative is
 * taking it when the webhook confirms payment, which means the last one can be
 * sold to three people who all reach a checkout page. Holding it is the lesser
 * problem: an abandoned checkout puts it back, and that is a job rather than a
 * disappointed customer.
 */
export async function placeOrder(
  checkout: Checkout,
): Promise<PlacedOrder | { error: string }> {
  // Seated: see `withSeat`. Ten shoppers at once froze the instance.
  return withSeat(() => placeOrderSeated(checkout));
}

async function placeOrderSeated(
  checkout: Checkout,
): Promise<PlacedOrder | { error: string }> {
  /*
   * Locked to this checkout for the whole of this — not just the write.
   *
   * Two presses close enough together are not "first, then second": they are
   * both here at once. A bare `select … for update` would not have helped —
   * outside a transaction it is its own statement, and the lock is gone
   * before the next one runs — so this holds one open around everything
   * below, which is what actually keeps the two from interleaving. The work
   * runs in it too, because `db` joins the transaction that is open: the
   * earlier order's cancellation, the new order, its lines and its claim on
   * the stock commit together, and a failure part-way leaves none of them.
   *
   * An advisory lock, not a row lock. The obvious row to lock is the checkout
   * itself, but nothing below writes it, and the order this call creates
   * does not exist yet to be locked. An advisory lock needs no row.
   *
   * Whichever arrives second then finds the first's order already pending —
   * lines, stock and all — and replaces the whole of it exactly as an
   * ordinary later retry would. Without the lock both find nothing to
   * replace and both write: two pending orders for one basket, each holding
   * its own claim on the stock, and — if both go on to be paid — one basket
   * charged twice.
   */
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`shop-checkout:${checkout.id}`}))`,
    );

    /*
     * One basket, one unpaid order.
     *
     * Payment can be started more than once on the same basket and routinely
     * is: a till tender refused for being short leaves the ticket open for a
     * second go, and a buyer who does not see the page change presses pay
     * again. Each attempt used to write another order, and each one claimed
     * the stock again — so a shop with four candles sold one and had none
     * left to sell, held by an order nobody would ever pay.
     *
     * The old one is let go rather than handed back, because the basket may
     * have changed between the two attempts. Returning the earlier order
     * would charge for what was in it a minute ago.
     *
     * First, before the basket is even read. The stock the abandoned attempt
     * was holding is the stock this one needs, so a basket with the last of
     * something in it is otherwise refused for want of what it is itself
     * holding.
     */
    await cancelPending(checkout.id, tx);

    const view = await viewCheckout(checkout, tx);
    if (!view) return { error: "that cart no longer exists" };
    if (!view.ready) {
      return { error: view.problems[0] ?? "the cart is not ready" };
    }
    /*
     * Each figure the order keeps, against the column that keeps it.
     *
     * A basket holds up to 999 of a thing and a price can be anything a
     * column holds, so 999 of a $100,000 machine is a $99.9M subtotal: a
     * figure no 32-bit column keeps, and the database's "integer out of
     * range" reached the shopper as a server error after they pressed Pay.
     */
    fits(view.totals.subtotalCents, "subtotal");
    fits(view.totals.discountCents, "discount");
    fits(view.totals.shippingCents, "shipping");
    fits(view.totals.serviceChargeCents, "service charge");
    fits(view.totals.taxCents, "tax");
    fits(view.totals.totalCents, "total");

    /*
     * A capped code, held by the order rather than counted at payment alone.
     *
     * The cap was checked when the basket was priced and the count went up
     * when the money arrived, so ten baskets holding the last use of a code
     * were all priced with it, all placed, all paid — ten redemptions of a
     * code good for one, and nine discounts the business never offered. Found
     * 10 October 2026 by placing ten at once.
     *
     * So an unpaid order holds a use, the way it holds stock: what counts is
     * the redemptions already paid for plus the orders still waiting to be.
     * Payment moves an order from one to the other in a single commit, and a
     * cancelled or abandoned one stops holding. Serialised per code, after the
     * checkout's own lock and never before it.
     */
    const code = view.discount?.code ?? null;
    if (code) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`shop-discount:${checkout.organizationId}:${code}`}))`,
      );
      const [capped] = await tx
        .select({
          maxRedemptions: shopDiscounts.maxRedemptions,
          redemptions: shopDiscounts.redemptions,
        })
        .from(shopDiscounts)
        .where(
          and(
            eq(shopDiscounts.organizationId, checkout.organizationId),
            eq(shopDiscounts.code, code),
          ),
        )
        .limit(1);
      if (capped && capped.maxRedemptions !== null) {
        const [held] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(shopOrders)
          .where(
            and(
              eq(shopOrders.organizationId, checkout.organizationId),
              eq(shopOrders.discountCode, code),
              eq(shopOrders.status, "pending"),
            ),
          );
        if (capped.redemptions + (held?.n ?? 0) >= capped.maxRedemptions) {
          return {
            error:
              "that code has been used as many times as it can be — remove it to pay without it",
          };
        }
      }
    }

    const settings = await settingsFor(checkout.organizationId, tx);
    /*
     * The same answer the basket was priced with — literally the same, taken
     * off the view computed four lines above rather than worked out a second
     * time.
     *
     * It used to be recomputed here, and the comment defending that said the
     * view had been rendered in a browser some minutes ago. It had not: the
     * view this reads is the one `placeOrder` just made, freshly, and a second
     * derivation of the same thing is only an opportunity for the two to
     * disagree about what was charged.
     */
    /*
     * Whether this is a rehearsal, copied from the basket and never derived.
     *
     * The till is the only thing that can say so. The first version read the
     * enabled processor's mode as well, on the argument that test keys cannot
     * take real money — and that is true and is not the same question. A shop
     * evaluating the product runs on test keys for a fortnight and keeps its own
     * books the whole time; silencing the ledger for it would delete the figures
     * it is evaluating. Seven of this repository's own posting tests said so,
     * being written the only way a test can be: against a processor in test
     * mode.
     *
     * So the processor's keys stay what they were — `test_mode` on the order,
     * for the figures that should not count a sandbox payment — and `rehearsal`
     * means nobody was ever going to be charged.
     */
    const rehearsal = checkout.rehearsal;

    const place = view.place;
    const shipping = await shippingFor(
      checkout.organizationId,
      checkout.shippingRateId,
      place,
      tx,
    );

    const [order] = await tx
      .insert(shopOrders)
      .values({
        organizationId: checkout.organizationId,
        checkoutId: checkout.id,
        number: await nextNumber(
          checkout.organizationId,
          settings.orderPrefix,
          tx,
        ),
        token: newToken(),
        status: "pending",
        email: checkout.email,
        customerName: checkout.shippingAddress?.name ?? null,
        shippingAddress: checkout.shippingAddress,
        billingAddress: checkout.billingAddress ?? checkout.shippingAddress,
        /*
         * Where this was taxed, and what said so — copied on, never inferred
         * back. An order posted somewhere could always have its place read off
         * the delivery address; a download has no address at all, so before
         * these columns a sale to a German consumer left nothing behind saying
         * it was German, and a return that cannot name the member state is a
         * return that cannot be filed.
         */
        taxCountry: place.country,
        taxRegion: place.region,
        taxBasis: place.basis,
        taxEvidence: place.evidence,
        currency: checkout.currency,
        /*
         * And what it is worth in the business's own money, at today's rate.
         *
         * Everything that adds sales up — the books, the dashboard, a
         * customer's lifetime spend — needs one unit, and the rate has to be
         * the one that stood when the sale happened. Null where the business
         * has never priced that currency; every reader counts that at par,
         * which is what all of them did before this column.
         */
        rateMicro: await rateOn(
          checkout.organizationId,
          checkout.currency,
          new Date(),
        ),
        subtotalCents: view.totals.subtotalCents,
        shippingCents: view.totals.shippingCents,
        // Carried onto the order with the words the customer was shown, so a
        // receipt reprinted next year says what was charged and why.
        serviceChargeCents: view.totals.serviceChargeCents,
        serviceChargeNote: checkout.serviceChargeNote ?? null,
        discountCents: view.totals.discountCents,
        taxCents: view.totals.taxCents,
        totalCents: view.totals.totalCents,
        // The code that was actually applied. One refused when the basket was
        // re-priced took nothing off, and must not be counted as redeemed.
        discountCode: code,
        shippingName: shipping?.name ?? null,
        rehearsal,
        note: checkout.note,
      })
      .returning();
    if (!order) throw new Error("order insert returned no row");

    // The lines carry their own copy of everything: a product renamed or
    // repriced next month must not change what a receipt says was bought.
    /** What has been written so far, so a refusal can give all of it back. */
    const placedLines: { id: string; variantId: string; quantity: number }[] =
      [];

    for (const [i, line] of view.lines.entries()) {
      const totals = view.totals.lines[i];
      const [variant] = await tx
        .select()
        .from(shopVariants)
        .where(eq(shopVariants.id, line.variantId))
        .limit(1);

      const [orderLine] = await tx
        .insert(shopOrderLines)
        .values({
          orderId: order.id,
          productId: line.productId,
          variantId: line.variantId,
          name: line.name,
          sku: line.sku,
          quantity: line.quantity,
          unitPriceCents: line.unitPriceCents,
          // Millionths are the truth; the basis-point column keeps the
          // nearest whole figure for anything still reading it.
          taxRatePpm: line.taxRatePpm,
          taxRateBp: Math.round(line.taxRatePpm / 100),
          taxCents: totals?.taxCents ?? 0,
          fileKey: variant?.fileKey ?? null,
        })
        .returning();
      if (!orderLine) throw new Error("order line insert returned no row");
      placedLines.push({
        id: orderLine.id,
        variantId: line.variantId,
        quantity: line.quantity,
      });

      /*
       * A rehearsal takes nothing off the shelf.
       *
       * Before this, a test order claimed stock like any other and held it
       * until somebody cancelled the order — so an owner learning the till on
       * a Sunday could sell the last of something to nobody, and the shop had
       * none left to sell on Monday. There is nothing to give back later
       * either: `releaseStock` finds no claim and does nothing, which is the
       * right answer rather than a special case.
       */
      if (
        !rehearsal &&
        !(await takeStock(
          order.organizationId,
          orderLine.id,
          line.variantId,
          line.quantity,
          tx,
        ))
      ) {
        // Somebody else took the last one between the basket being viewed
        // and this moment. Everything already claimed goes back before we
        // refuse.
        for (const placed of placedLines) {
          await returnStock(placed.variantId, placed.id, placed.quantity, tx);
        }
        await tx
          .delete(shopOrderLines)
          .where(eq(shopOrderLines.orderId, order.id));
        await tx.delete(shopOrders).where(eq(shopOrders.id, order.id));
        return { error: "there are not enough left" };
      }
    }

    await note(order, "placed", `Order ${order.number} placed`, null, tx);
    return { order, view, lines: placedLines };
  });
}

/** Adds a line to an order's history. */
export async function note(
  order: Pick<Order, "id" | "organizationId">,
  type: string,
  body: string,
  userId?: string | null,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<void> {
  await on.insert(shopOrderEvents).values({
    organizationId: order.organizationId,
    orderId: order.id,
    type,
    body,
    userId: userId ?? null,
  });
}

/**
 * The one account page across every module, for a contact who already has a
 * token — never minted here. `linkContact` mints one for every contact it
 * touches, so by the time an order carries a `contactId` its contact already
 * has one; a contact with none yet (nothing has linked it) gets no link
 * rather than a broken one.
 */
export async function accountUrlFor(
  organizationId: string,
  contactId: string | null,
): Promise<string | null> {
  if (!contactId) return null;
  const base = configuredBaseUrl();
  if (!base) return null;
  const [contact] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  return contact?.portalToken ? `${base}/account/${contact.portalToken}` : null;
}

/**
 * A quiet, single line — never the reason to reach for a bigger banner. It is
 * skipped entirely rather than left pointing nowhere, which is why every
 * caller may pass `null`.
 */
export function appendAccountLink(
  html: string,
  accountUrl: string | null | undefined,
): string {
  if (!accountUrl) return html;
  const line = `<p style="color:#666;font-size:12px;margin-top:16px"><a href="${accountUrl.replace(/"/g, "%22")}">See everything you have with us</a></p>`;
  // Inside the page, not after `</html>`, where a mail client may drop it.
  const end = html.lastIndexOf("</body>");
  return end === -1 ? html + line : html.slice(0, end) + line + html.slice(end);
}

/**
 * Telling the buyer, without ever being the reason a payment fails.
 *
 * Everything this wraps is a side effect of an order that has already been
 * paid for: the money is taken, the sale is posted, the stock is gone. An
 * instance with no mail configured is the normal self-hosted case, and a
 * provider that times out is an ordinary Tuesday — neither may turn a paid
 * order into a failed webhook, because the provider would retry it and the
 * second attempt would find an order it had already applied.
 *
 * So this swallows, and says so in the log. The same contract `signInEvents`
 * makes in Core about writing the audit trail.
 *
 * And it sends once the transaction it is called from has committed, never
 * from inside it. A payment is applied in one transaction holding the order
 * and its discount code; a slow mail server held both for as long as it
 * took, and past the pool's minute idle in a transaction the session was
 * killed and the payment rolled back with the email already gone. Any other
 * rollback did the same, and the processor's retry then sent it twice.
 *
 * `accountUrl` is only ever set on the payment confirmation — see the call
 * site. A despatch notice already exists to say one thing ("it's on its
 * way"); it does not also need to sell the unified account page.
 */
export async function tellTheBuyer(
  order: { number: string; email: string | null; token: string },
  message: (orderUrl: string | undefined) => { subject: string; html: string },
  accountUrl?: string | null,
): Promise<void> {
  const to = order.email;
  if (!to) return;
  await afterCommit(async () => {
    try {
      if (!mailConfigured()) return;
      const base = configuredBaseUrl();
      const orderUrl = base ? `${base}/shop/orders/${order.token}` : undefined;
      const { subject, html } = message(orderUrl);
      await emailAdapter().send({
        to,
        subject,
        html: appendAccountLink(html, accountUrl),
      });
    } catch (err) {
      console.error(
        `[shop] could not email the buyer about ${order.number}: ${(err as Error).message}`,
      );
    }
  });
}

/**
 * A payment event as the shop reads it.
 *
 * `refundedToDateCents` is for a processor whose refund event reports the
 * total handed back on the payment so far rather than the refund it is about.
 * Stripe's does: `charge.refunded` carries the charge's `amount_refunded`, so a
 * second refund of 20 after one of 30 arrives saying 50. Read as one refund's
 * amount, that refunded 50 more. And a refund sent from the shop's own refund
 * button is applied on the way out and then announced by the processor too, so
 * every partial refund made here was booked twice. A running total is applied
 * as the difference from what this order already says, which makes the
 * announcement of a refund already recorded a no-op, in whatever order the
 * processor sends them.
 */
export type ShopPaymentEvent = PaymentEvent & {
  refundedToDateCents?: number;
  /**
   * Heard from the processor's webhook rather than made here.
   *
   * A refund that says so is not believed: its figure and its order are the
   * message's word, so the running total is asked of the processor about this
   * order's own payment (`refundedByProcessor`) before anything moves.
   */
  heard?: boolean;
};

/**
 * Applies a provider event to an order, exactly once — even when the
 * provider delivers it more than once, and even when two deliveries arrive
 * at the same moment.
 *
 * Providers retry, and a retried "paid" that posts a second journal entry
 * would overstate income silently. The order's own status is the guard: an
 * order already paid ignores a second paid event. The lock acquired below is
 * what makes that guard mean anything for two deliveries that overlap —
 * without it, both read "pending" before either has written "paid".
 *
 * `applied: false` says nothing about whose event it was. An order already
 * settled is not applied and is emphatically the shop's; an event for an
 * invoice is not applied and is not. `NOT_OURS` is what separates them, and
 * the payment consumer answers the platform with it — claiming everything
 * would swallow the invoice payments this endpoint exists to deliver.
 */
export const NOT_OURS = "unknown order";

export async function applyPaymentEvent(
  orgId: string,
  event: ShopPaymentEvent,
  provider?: PaymentProvider,
): Promise<{ applied: boolean; reason?: string }> {
  // Seated: see `withSeat`. Ten deliveries at once froze the instance.
  return withSeat(() => applyPaymentEventSeated(orgId, event, provider));
}

/**
 * `applyPaymentEvent` for a caller that already holds a seat — the refund
 * route, which holds its own lock around the processor call and this.
 */
export async function applyPaymentEventSeated(
  orgId: string,
  event: ShopPaymentEvent,
  provider?: PaymentProvider,
): Promise<{ applied: boolean; reason?: string }> {
  const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // A reference is either our own order id or the provider's session id, and
  // the two are not interchangeable: asking Postgres to match "cs_abc123"
  // against a uuid column is an error, not a miss, and would turn every
  // webhook into a 500.
  const byId = UUID.test(event.reference)
    ? (
        await db
          .select()
          .from(shopOrders)
          .where(
            and(
              eq(shopOrders.organizationId, orgId),
              eq(shopOrders.id, event.reference),
            ),
          )
          .limit(1)
      )[0]
    : undefined;

  const found =
    byId ??
    (
      await db
        .select()
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, orgId),
            eq(shopOrders.providerReference, event.reference),
          ),
        )
        .limit(1)
    )[0];
  if (!found) return { applied: false, reason: NOT_OURS };

  /*
   * Locked to this order for the whole of what follows.
   *
   * A processor can and does deliver the same event twice, and not always
   * far enough apart for the first delivery to have finished: two workers,
   * or a retry sent because the first response was slow rather than absent.
   * The status check below is the guard against a retry that arrives after
   * the first is done — but two deliveries that arrive *together* both read
   * "pending" before either has written "paid", and both would post a
   * journal entry for the same sale. The lock is what makes the check mean
   * anything: the second delivery waits for the first to commit, then reads
   * the status the first one left behind.
   *
   * Everything below runs in this transaction, because `db` joins the one
   * that is open: the status, the books, the stock and the record that the
   * event was applied commit together. A failure anywhere rolls the whole
   * event back, and the processor's retry does it again from the start. The
   * buyer's email waits for the commit — see `tellTheBuyer`.
   *
   * An advisory lock rather than a row lock on the order. It was chosen when
   * the writes below ran on other connections, where a row lock held here
   * made them wait for this transaction while it waited for them; they no
   * longer do, and the advisory lock is kept because it serialises the same
   * thing without depending on which statement touches the row first.
   */
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`shop-order:${found.id}`}))`,
    );

    // Re-read now that the lock is held: a concurrent delivery may have
    // already settled this order while this one was finding it.
    const [locked] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, found.id))
      .limit(1);
    // Found a moment ago and gone now: still this shop's event, and still not
    // something to hand back for another module to claim.
    if (!locked) return { applied: false, reason: "vanished" };
    return applyLockedPaymentEvent(locked, event, provider);
  });
}

/**
 * What a payment for a cancelled order turns into.
 *
 * - The basket's newer order is still unpaid: the paid one wins. The newer one
 *   is cancelled and its hold on the stock — and on a capped code, which an
 *   unpaid order holds by being unpaid — passes back to the one the buyer
 *   actually paid for. All in one commit, and the newer order is cancelled
 *   only if it is still pending, so its own payment landing at the same
 *   moment wins one way or the other and never both.
 * - The newer one is paid too, or the goods have gone, or nothing superseded
 *   it (somebody cancelled it by hand): the payment is refunded through the
 *   processor. The money is booked in and out through Payments to Return, so
 *   a refund the processor refuses stays on the books as money owed back
 *   rather than vanishing.
 *
 * Runs under the order's lock, like everything `applyLockedPaymentEvent` does.
 */
const PAYMENTS_TO_RETURN = {
  code: "2160",
  name: "Payments to Return",
  type: "liability",
} as const;

class CannotRevive extends Error {}

async function lateArrival(
  found: Order,
  event: PaymentEvent,
  provider?: PaymentProvider,
): Promise<
  "revived" | { applied: boolean; recorded?: boolean; reason: string }
> {
  /*
   * What the processor took, not what the message said it took. The amount
   * handed back below and posted through Payments to Return was the event's
   * own figure, so a message naming more than was paid refunded more than was
   * paid. Without a processor to ask, the order's own total stands.
   */
  let takenCents = found.totalCents;
  if (provider?.confirmPaid) {
    const confirmed = await provider.confirmPaid(
      found.providerReference ?? found.id,
    );
    if (!confirmed.paid) return { applied: false, reason: "unconfirmed" };
    if (
      Number.isInteger(confirmed.amountCents) &&
      (confirmed.amountCents as number) > 0
    ) {
      takenCents = confirmed.amountCents as number;
    }
  }

  const [newer] = found.checkoutId
    ? await db
        .select()
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.organizationId, found.organizationId),
            eq(shopOrders.checkoutId, found.checkoutId),
            ne(shopOrders.id, found.id),
            gte(shopOrders.placedAt, found.placedAt),
            ne(shopOrders.status, "cancelled"),
          ),
        )
        .orderBy(desc(shopOrders.placedAt))
        .limit(1)
    : [];

  if (newer?.status === "pending") {
    const revived = await db
      .transaction(async (tx) => {
        const [letGo] = await tx
          .update(shopOrders)
          .set({ status: "cancelled", cancelledAt: new Date() })
          .where(
            and(eq(shopOrders.id, newer.id), eq(shopOrders.status, "pending")),
          )
          .returning({ id: shopOrders.id });
        // Its own payment got there first.
        if (!letGo) throw new CannotRevive();
        await releaseStock(newer, tx);
        if (!found.rehearsal) {
          const lines = await tx
            .select()
            .from(shopOrderLines)
            .where(eq(shopOrderLines.orderId, found.id));
          for (const line of lines) {
            if (!line.variantId) continue;
            const held = await takeStock(
              found.organizationId,
              line.id,
              line.variantId,
              line.quantity,
              tx,
            );
            if (!held) throw new CannotRevive();
          }
        }
        await tx
          .update(shopOrders)
          .set({ status: "pending", cancelledAt: null })
          .where(
            and(
              eq(shopOrders.id, found.id),
              eq(shopOrders.status, "cancelled"),
            ),
          );
        await note(
          newer,
          "cancelled",
          `Replaced by ${found.number}, which was paid for first`,
          null,
          tx,
        );
        return true;
      })
      .catch((error) => {
        if (error instanceof CannotRevive) return false;
        throw error;
      });
    if (revived) return "revived";
  }

  return giveItBack(found, takenCents, provider);
}

/** A payment nobody can be sold anything for, handed back. */
async function giveItBack(
  found: Order,
  amount: number,
  provider?: PaymentProvider,
): Promise<{ applied: boolean; recorded?: boolean; reason: string }> {
  const settings = await settingsFor(found.organizationId);
  const books = !found.rehearsal && settings.postToLedger;
  const owed = books
    ? await ensureAccount(found.organizationId, PAYMENTS_TO_RETURN)
    : null;
  const money = books
    ? await moneyAccount(found.organizationId, { method: "card" })
    : null;
  const received = `shop-late:${found.id}`;
  if (owed && money && !(await alreadyPosted(found.organizationId, received))) {
    await postJournalEntry(
      found.organizationId,
      `Paid for ${found.number} after it was cancelled`,
      received,
      postingsInBase(
        [
          { accountId: money, debitCents: amount },
          { accountId: owed, creditCents: amount },
        ],
        found.rateMicro,
      ),
    );
  }

  const account = provider ? null : await activeAccount(found.organizationId);
  const processor =
    provider ??
    (account && account.provider === found.provider
      ? providerFrom(account)
      : undefined);
  const result = processor?.refund
    ? await processor.refund(
        found.providerReference ?? found.id,
        amount,
        found.currency,
        // Once per order: it gives back the whole of a late payment.
        `shop-late-refund:${found.id}`,
      )
    : { ok: false, amountCents: 0, message: "no processor to refund through" };

  if (!result.ok) {
    console.warn(
      `[shop] ${found.number} was paid after it was cancelled and could not be refunded: ${result.message ?? "refused"}`,
    );
    await note(
      found,
      "note",
      `Paid ${(amount / 100).toFixed(2)} ${found.currency} after it was cancelled. The refund was refused (${result.message ?? "no reason given"}) — give it back at the processor.`,
    );
    // Not marked applied, so the processor's retry tries the refund again.
    return {
      applied: false,
      reason: "paid after it was cancelled; refund refused",
    };
  }

  if (owed && money) {
    await postJournalEntry(
      found.organizationId,
      `Refunded ${found.number}, paid after it was cancelled`,
      `shop-late-refund:${found.id}`,
      postingsInBase(
        [
          { accountId: owed, debitCents: amount },
          { accountId: money, creditCents: amount },
        ],
        found.rateMicro,
      ),
    );
  }
  // Both figures, so the processor's own refund event finds nothing left.
  await db
    .update(shopOrders)
    .set({
      paidCents: amount,
      refundedCents: amount,
      paidAt: new Date(),
      refundedAt: new Date(),
    })
    .where(eq(shopOrders.id, found.id));
  await note(
    found,
    "refunded",
    `Paid ${(amount / 100).toFixed(2)} ${found.currency} after it was cancelled, and refunded`,
  );
  return {
    applied: false,
    recorded: true,
    reason: "paid after it was cancelled; refunded",
  };
}

/** Whether this shop has already acted on an event with this id. */
async function alreadyApplied(order: Order, eventId: string): Promise<boolean> {
  const [seen] = await db
    .select({ id: shopAppliedPaymentEvents.id })
    .from(shopAppliedPaymentEvents)
    .where(
      and(
        eq(shopAppliedPaymentEvents.organizationId, order.organizationId),
        eq(shopAppliedPaymentEvents.eventId, eventId),
      ),
    )
    .limit(1);
  return Boolean(seen);
}

/**
 * Written down once the work is done, so a delivery that threw can be retried.
 *
 * `onConflictDoNothing` because the read above and this write are not one
 * statement; under the lock nothing else can get between them, and the clause
 * costs nothing while removing the need to prove that.
 */
async function markApplied(order: Order, event: PaymentEvent): Promise<void> {
  if (!event.eventId) return;
  await db
    .insert(shopAppliedPaymentEvents)
    .values({
      organizationId: order.organizationId,
      orderId: order.id,
      eventId: event.eventId,
      status: event.status,
    })
    .onConflictDoNothing();
}

/** The part of `applyPaymentEvent` that runs holding the order's lock. */
async function applyLockedPaymentEvent(
  arrived: Order,
  told: ShopPaymentEvent,
  provider?: PaymentProvider,
): Promise<{ applied: boolean; reason?: string }> {
  let found = arrived;
  let event = told;
  /*
   * Has this exact event been acted on before?
   *
   * The guard used to be the order's own status — a paid order refuses a
   * second payment, a refunded one refuses a second refund. That is exact
   * while an order is refunded wholly and once, and it stops being a guard the
   * moment part of one can be handed back: a partly refunded order is still
   * `paid`, so a redelivered refund would apply again and a customer would be
   * paid twice out of a business that is owed the difference.
   *
   * **Read here, written after the work succeeds.** Everything under this
   * lock is one transaction, so the claim and the work commit or roll back
   * together: a consumer that throws takes the claim back with it, and the
   * delivery the processor retries does the whole job again rather than
   * being refused as a duplicate of one that never happened.
   *
   * Nothing races, because the advisory lock above serialises every delivery
   * for this order: the second one waits, then reads the row the first wrote.
   *
   * An event with no id is neither checked nor claimed. Every caller sets one,
   * and a caller that did not would otherwise collapse every event onto one
   * empty string and silently do nothing from the second sale onwards.
   */
  if (event.eventId && (await alreadyApplied(found, event.eventId))) {
    return { applied: false, reason: "already applied" };
  }

  if (event.status === "paid") {
    /*
     * Money for an order that was cancelled before it arrived.
     *
     * A second press of pay cancels the first attempt's order and places
     * another, and the first attempt's payment page is still open in a tab. A
     * buyer who pays there paid real money for an order this used to refuse
     * as "already settled" — the processor kept it and nothing here said so.
     * See `lateArrival`: the paid one takes over if the newer one is still
     * unpaid, and otherwise the money goes back.
     */
    if (found.status === "cancelled" && !found.paidAt) {
      const late = await lateArrival(found, event, provider);
      if (late !== "revived") {
        if (late.applied || late.recorded) await markApplied(found, event);
        return { applied: late.applied, reason: late.reason };
      }
      found = { ...found, status: "pending", cancelledAt: null };
    }
    if (found.status !== "pending") {
      return { applied: false, reason: "already settled" };
    }

    // Ask the provider directly whether the money exists, rather than taking
    // the webhook's word for it. A signature says a message came from the
    // provider; this says the payment happened, and for how much.
    // PayPal reports the fee on the webhook; Stripe reports it on the
    // confirmation below. Whichever arrives, an absent fee stays absent.
    let feeCents = event.feeCents;
    let confirmedCents: number | undefined;

    if (provider?.confirmPaid) {
      const confirmed = await provider.confirmPaid(
        found.providerReference ?? found.id,
      );
      feeCents ??= confirmed.feeCents;
      if (!confirmed.paid) {
        console.warn(
          `[shop] refusing to mark ${found.number} paid: the provider does not confirm it`,
        );
        return { applied: false, reason: "unconfirmed" };
      }
      // A confirmed payment for the wrong amount is not this order's payment,
      // and one that did not say what it was worth is not a figure at all —
      // skipping the comparison then let the message's own amount stand.
      if (confirmed.amountCents !== found.totalCents) {
        console.warn(
          `[shop] refusing ${found.number}: provider says ${confirmed.amountCents}, order says ${found.totalCents}`,
        );
        return { applied: false, reason: "amount mismatch" };
      }
      confirmedCents = confirmed.amountCents;
    }

    // A fee that is not a whole number of cents, is negative, or exceeds what
    // the customer paid is not a fee — it is a provider change or a bug, and
    // honouring it would credit Cash with a negative amount. Dropped rather
    // than clamped: a wrong number quietly made plausible is worse than none.
    if (
      feeCents !== undefined &&
      (!Number.isInteger(feeCents) ||
        feeCents < 0 ||
        feeCents > found.totalCents)
    ) {
      console.warn(
        `[shop] ignoring an implausible fee of ${feeCents} on ${found.number}`,
      );
      feeCents = undefined;
    }

    /*
     * What was actually taken, which is not always what was rung up.
     *
     * `paidCents` has always been documented as that and always been written
     * as the total anyway, which is the same number everywhere money arrives
     * through a processor and is not at a counter: a till discount is money
     * the business chose not to take, and the sale it belongs to recorded the
     * full amount as paid. The customer's spend was overstated by every
     * discount ever given, and the refund route — which allows back at most
     * `paidCents - refundedCents` — would have handed back money nobody paid.
     *
     * An amount larger than the order, or one that is not a whole number of
     * cents, is not a payment figure; it is dropped rather than believed.
     */
    const takenCents =
      confirmedCents ??
      (Number.isInteger(event.amountCents) &&
      (event.amountCents as number) >= 0 &&
      (event.amountCents as number) <= found.totalCents
        ? (event.amountCents as number)
        : found.totalCents);

    /*
     * Claimed, posted, counted and fulfilled in one commit.
     *
     * "Paid" is what makes a redelivery skip, so every write that has to happen
     * because the order was paid belongs with the write that says so — an order
     * marked paid that then failed to issue its download links left the
     * provider's retry finding it settled and doing nothing, with the same
     * result for the buyer as a lost sale.
     *
     * The books used to be posted *before* this block and outside it, so that a
     * posting which threw left the order pending for the retry to pick up.
     * Inside one transaction that property is stronger rather than weaker: a
     * throw anywhere takes the status back with it, so the retry still does the
     * whole job, and there is no longer an order that is paid with nothing in
     * the ledger *or* an entry with no order to match it.
     *
     * And the claim is a condition, not a check. `status !== "pending"` is read
     * at the top of this function, and the update wrote on the order's id — so
     * two payment events for one order arriving together both passed, and both
     * posted the sale, counted the discount and issued the download links.
     * `alreadyPosted` could not stop the double posting either, because it is a
     * read too. The platform's event table deduplicates one delivery arriving
     * twice; two *different* events about one order are what reaches this.
     */
    const settled = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(shopOrders)
        .set({
          status: "paid",
          paidAt: new Date(),
          paidCents: takenCents,
          feeCents: feeCents ?? 0,
        })
        .where(
          and(eq(shopOrders.id, found.id), eq(shopOrders.status, "pending")),
        )
        .returning({ id: shopOrders.id });
      // Somebody else settled it. Nothing posted, nothing fulfilled, nothing
      // counted — theirs is the one that happened.
      if (!claimed) return false;

      await postSale(
        found,
        feeCents ?? 0,
        tx,
        event.cardCents,
        event.reliefCents,
      );
      if (found.discountCode) await countRedemption(found, tx);
      await fulfilDigital(found, tx);
      return true;
    });

    if (!settled) return { applied: false, reason: "already settled" };

    // Linked before the buyer is told, not after: the confirmation is the
    // one email worth pointing at the unified account page, and that needs
    // the contact — and its portal token — to already exist.
    const contactId = await linkContact(found);
    if (contactId) {
      await db
        .update(shopOrders)
        .set({ contactId })
        .where(eq(shopOrders.id, found.id));
    }

    const shop = await settingsFor(found.organizationId);
    const business = await businessIdentity(found.organizationId);
    await tellTheBuyer(
      found,
      (orderUrl) =>
        orderPaidEmail({
          number: found.number,
          totalCents: found.totalCents,
          currency: found.currency,
          businessName: shop.name ?? undefined,
          orderUrl,
          // The seller's figures and footer, under the business's own name.
          business,
          sentrelloCredit: true,
        }),
      await accountUrlFor(found.organizationId, contactId),
    );
    await note(
      found,
      "paid",
      `Paid ${(found.totalCents / 100).toFixed(2)} ${found.currency}`,
    );
    await markApplied(found, event);
    return { applied: true };
  }

  if (event.status === "refunded") {
    /*
     * What is left to give back, which is the guard now.
     *
     * It used to be `found.status !== "refunded"`, and that is exact only while
     * a sale is refunded wholly and once. The first partial refund flipped the
     * status, and every one after it fell through this branch and did nothing
     * at all — money handed back at the processor, nothing in the books, and no
     * refusal anybody could see. The comment at the top of this function has
     * described the right design since the idempotency record was built for it;
     * this is the branch catching up.
     *
     * Against `paidCents`, not `totalCents`: the books reverse the sale at the
     * price of the goods, which is what was sold, but nobody can be handed back
     * more than they handed over — and on a discounted counter sale those are
     * two different figures.
     */
    /*
     * Asked, when the processor's webhook is what said so.
     *
     * The event named an order and a figure, and both were believed: the
     * reference picked which order lost money in the books and the amount
     * decided how much. The processor is asked instead, with this business's
     * own key, about the payment this order opened — the running total it
     * gives replaces whatever the message carried, and a payment in another
     * currency, or one that is not this order's, moves nothing.
     */
    if (event.heard) {
      const account = await activeAccount(found.organizationId);
      if (!account || account.provider !== found.provider) {
        return { applied: false, reason: "unconfirmed" };
      }
      const truth = await refundedByProcessor(account, found);
      if (!truth) return { applied: false, reason: "unconfirmed" };
      if (truth.currency !== found.currency.toUpperCase()) {
        return { applied: false, reason: "currency mismatch" };
      }
      event = {
        ...event,
        amountCents: undefined,
        refundedToDateCents: truth.refundedCents,
      };
    }

    const payable = found.paidCents > 0 ? found.paidCents : found.totalCents;
    const remaining = payable - found.refundedCents;
    if (remaining <= 0) {
      return { applied: false, reason: "that sale is already refunded" };
    }

    // A running total says how much more is going back: whatever it holds
    // beyond what this order has already recorded. See `ShopPaymentEvent`.
    const asked =
      event.refundedToDateCents !== undefined
        ? event.refundedToDateCents - found.refundedCents
        : (event.amountCents ?? remaining);
    const amount = Math.min(asked, remaining);
    if (amount <= 0) {
      return { applied: false, reason: "there is nothing left to refund" };
    }

    const refunded = found.refundedCents + amount;

    /*
     * Two figures, and keeping them apart is the whole of this branch.
     *
     * `amountCents` is what somebody is handed back, which is the unit
     * `refunded_cents` is in and the unit every reader of it uses — the shop's
     * own refund route bounds a processor refund by `paidCents -
     * refundedCents`. The books, though, reverse the *price of the goods*,
     * because that is what was sold: on a discounted counter sale a customer
     * hands over 800 for 1000 of goods, and the 200 was posted separately as
     * relief by whoever gave it.
     *
     * So the posting figure is derived, and derived **cumulatively**. Rounding
     * each part on its own drifts — and this is a money path, so a cent that
     * drifts is a cent that sits in Tax Payable for ever. The difference of two
     * running allocations sums to `totalCents` exactly by construction.
     */
    const goodsUpTo = (paidSoFar: number) =>
      payable > 0 ? Math.round((found.totalCents * paidSoFar) / payable) : 0;
    const goodsBefore = goodsUpTo(found.refundedCents);
    const goodsStep = goodsUpTo(refunded) - goodsBefore;

    // The books first, for the reason the sale above states. Apportioned in
    // `postRefund`: refunding half an order refunds half its tax, or Tax
    // Payable keeps money the business gave back. Named by the running total,
    // because two equal parts would otherwise share one entry.
    await postRefund(
      found,
      goodsBefore,
      goodsStep,
      refunded,
      event.cardCents,
      event.reliefCents,
    );
    const whole = refunded >= payable;

    /*
     * The status, the downloads and the shelf in one commit. Written one after
     * another, a release that failed after the status left a refunded order
     * still holding its goods — and nothing comes back for a refunded order,
     * so the shop's availability stayed short by them for good.
     */
    await db.transaction(async (tx) => {
      await tx
        .update(shopOrders)
        .set({
          /*
           * `paid` until the last penny is back.
           *
           * A partly refunded order is still a paid order — it has goods against
           * it, a customer, and a balance somebody may ask about — and calling it
           * `refunded` would take it out of every report that counts sales while
           * most of its money was still the business's.
           */
          status: whole ? "refunded" : found.status,
          refundedAt: whole ? new Date() : found.refundedAt,
          // What was handed back, which is what this column has always meant.
          refundedCents: refunded,
        })
        .where(
          and(
            eq(shopOrders.id, found.id),
            eq(shopOrders.organizationId, found.organizationId),
          ),
        );

      /*
       * Downloads end when the *whole* sale does, not when part of it does.
       *
       * Access ending with a refund is right — leaving the links live would sell
       * a file to anybody willing to ask for their money back. Ending it on a
       * partial refund is not: somebody who returned a mug and kept an album
       * would lose the album, and the first version of this did exactly that the
       * moment partial refunds became possible.
       */
      if (whole) {
        await tx
          .delete(shopDownloads)
          .where(eq(shopDownloads.orderId, found.id));

        /*
         * And the goods go back on the shelf, if they never left it.
         *
         * Stock is a *claim* until it ships — `allocate` raises `allocated` and
         * `shipAllocated` is what writes the count down and drops the claim. So an
         * order paid for and refunded with nothing shipped was holding goods
         * nobody would ever receive, and nothing released them: the
         * abandoned-order sweep takes only orders that are `pending` *and* unpaid,
         * and a refunded one is neither. The claim was held for ever and the shop's
         * own availability was short by every refund it had given.
         *
         * Safe to call either way, which is why it is not conditional on
         * fulfilment. A shipped line has no allocation rows left, so this finds
         * none and does nothing; a refunded presale decrements the promise, which
         * is the right answer for one of those too.
         *
         * **On a full refund only**, and that is a limit rather than an
         * oversight. A refund of part of an order is an *amount*, and an amount
         * cannot say which units came back — restocking a share of a line would
         * be inventing a fact about goods nobody looked at. Line-level refunds
         * are where that question gets answered: the quantity deducted per line
         * is kept so a return can decide.
         */
        await releaseStock(found, tx);
      }
    });

    await note(
      found,
      "refunded",
      whole
        ? `Refunded ${(amount / 100).toFixed(2)} ${found.currency}`
        : `Refunded ${(amount / 100).toFixed(2)} ${found.currency} of ` +
            `${(payable / 100).toFixed(2)}, leaving ` +
            `${((payable - refunded) / 100).toFixed(2)}`,
    );
    await markApplied(found, event);
    return { applied: true };
  }

  if (event.status === "failed" && found.status === "pending") {
    // A failure the processor's webhook reported is checked against the
    // processor's own record of this order's payment: a message saying
    // "failed" about a payment that went through would cancel a paid order
    // and put its goods back on the shelf.
    if (event.heard && provider?.confirmPaid && found.providerReference) {
      const said = await provider.confirmPaid(found.providerReference);
      if (said.paid) return { applied: false, reason: "paid after all" };
    }
    // Claimed on the status, with the release in the same commit: the nightly
    // sweep cancels without this order's lock, and a second release takes a
    // presale's promised count down twice.
    const released = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(shopOrders)
        .set({ status: "cancelled", cancelledAt: new Date() })
        .where(
          and(eq(shopOrders.id, found.id), eq(shopOrders.status, "pending")),
        )
        .returning({ id: shopOrders.id });
      if (!claimed) return false;
      await releaseStock(found, tx);
      return true;
    });
    if (!released) return { applied: false, reason: "already settled" };
    await note(found, "cancelled", "The payment did not complete");
    await markApplied(found, event);
    return { applied: true };
  }

  return { applied: false };
}

/**
 * Whether an event has already reached the books.
 *
 * The entries below are posted before the row that records them, so a run
 * that posted and then failed to write the row is re-entered — and would post
 * a second time without this. Nothing in the ledger enforces one entry per
 * source, so the guard has to be the query.
 */
async function alreadyPosted(
  orgId: string,
  source: string,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<boolean> {
  const [entry] = await on
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, source),
      ),
    )
    .limit(1);
  return !!entry;
}

/**
 * Selling is an accounting event: Dr Cash / Cr Income, plus tax.
 *
 * A discount is its own debit rather than a smaller credit to income. The
 * business earned the full price and gave some of it away, and those are two
 * facts a P&L should show separately — otherwise nobody can answer whether
 * running the codes was worth it.
 *
 * The processor's fee is the same argument about a different party. A card
 * sale of 100 puts about 97 in the bank, so debiting Cash for 100 leaves the
 * books disagreeing with the bank statement on every single order. Cash is
 * debited for what landed and the fee is its own expense — the entry balances
 * either way, but only one of them reconciles.
 *
 * `feeCents` is 0 when the processor has not said, which posts exactly the
 * entry this function posted before fees existed.
 */
/**
 * Where an order's tax is owed, as amounts per account.
 *
 * It all went to the shared Tax Payable, which neither the US nor the
 * Canadian return reads: a business selling through the Shop or the till filed
 * returns missing that tax, with a warning beside them saying so. Each rate on
 * the order is named now — a state's sales tax, GST beside a province's own —
 * from where the sale was made, and its tax goes to that tax's own account.
 * A rate that cannot be named, VAT among them, stays where the VAT return
 * reads it.
 *
 * Shipping and a service charge carry their tax in the order's total only, not
 * on a line, so what the lines do not account for joins the largest rate.
 */
async function taxCredits(
  order: Order,
  tx?: DbTx,
): Promise<{ accountId: string; cents: number }[]> {
  if (order.taxCents === 0) return [];
  const lines = await (tx ?? db)
    .select({
      ratePpm: shopOrderLines.taxRatePpm,
      rateBp: shopOrderLines.taxRateBp,
      taxCents: shopOrderLines.taxCents,
    })
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));
  const byRate = new Map<number, number>();
  for (const line of lines) {
    const rate = line.ratePpm ?? (line.rateBp ?? 0) * 100;
    if (line.taxCents === 0 || rate <= 0) continue;
    byRate.set(rate, (byRate.get(rate) ?? 0) + line.taxCents);
  }
  const onLines = [...byRate.values()].reduce((n, c) => n + c, 0);
  let unnamed = 0;
  const residual = order.taxCents - onLines;
  if (residual !== 0) {
    const largest = [...byRate.entries()].sort((a, b) => b[1] - a[1])[0];
    if (largest) byRate.set(largest[0], largest[1] + residual);
    else unnamed += residual;
  }

  const credits: { accountId: string; cents: number }[] = [];
  const place = { country: order.taxCountry, region: order.taxRegion };
  for (const [rate, cents] of byRate) {
    const taxes = await saleTaxesFor(order.organizationId, place, rate);
    if (!taxes) {
      unnamed += cents;
      continue;
    }
    for (const part of splitCharge(cents, taxes)) {
      if (part.cents === 0) continue;
      credits.push({
        accountId: await taxAccountFor(order.organizationId, part.tax),
        cents: part.cents,
      });
    }
  }
  if (unnamed !== 0) {
    credits.push({
      accountId: await ensureAccount(
        order.organizationId,
        CORE_ACCOUNTS.taxPayable,
      ),
      cents: unnamed,
    });
  }
  return credits;
}

/**
 * Where the money for a sale is, as journal lines of `cents` on one side.
 *
 * Every sale and refund debited Cash, so a card sale sat in the till's account
 * and the drawer, the bank and the books never agreed. What a card took waits
 * with the processor until its payout; the rest is notes. `cardCents` comes
 * from a till that knows how it was paid. Without it the order says: a
 * processor took it all, or nobody did and it was cash.
 *
 * What a till gave away — `reliefCents` — goes to Till Discounts Clearing,
 * where the till's own discount entry meets it. The card part is exact, and
 * Cash takes what is left, which is the notes and nothing else: the till posts
 * its cash rounding against Cash too, so on every kind of sale Cash ends at
 * what the drawer holds, and never moves by a discount in and back out.
 */
async function tenderLines(
  order: Order,
  cents: number,
  side: "debitCents" | "creditCents",
  cardCents?: number,
  reliefCents = 0,
  // The settling transaction, when there is one: an account found or made on
  // a second connection while it is open is how the pool runs dry.
  conn?: DbTx,
): Promise<{ accountId: string; debitCents?: number; creditCents?: number }[]> {
  const relief = Math.max(0, Math.min(cents, reliefCents));
  const card =
    cardCents === undefined
      ? order.provider
        ? cents - relief
        : 0
      : Math.max(0, Math.min(cents - relief, cardCents));
  const lines = [];
  if (relief > 0) {
    lines.push({
      accountId: await ensureAccount(
        order.organizationId,
        CORE_ACCOUNTS.tillRelief,
        conn,
      ),
      [side]: relief,
    });
  }
  if (card > 0) {
    lines.push({
      accountId: await moneyAccount(
        order.organizationId,
        { method: "card" },
        conn,
      ),
      [side]: card,
    });
  }
  if (cents - card - relief !== 0 || lines.length === 0) {
    lines.push({
      accountId: await moneyAccount(
        order.organizationId,
        { method: "cash" },
        conn,
      ),
      [side]: cents - card - relief,
    });
  }
  return lines;
}

async function postSale(
  order: Order,
  feeCents = 0,
  tx?: DbTx,
  cardCents?: number,
  reliefCents?: number,
): Promise<void> {
  /*
   * A rehearsal posts nothing at all.
   *
   * Not a harmless entry, not a reversing pair: nothing. The ledger is the
   * source of truth for every report, and a sandbox sale in it is a figure
   * somebody files a return on. The check is here rather than at the call
   * sites because there are six of those and a seventh will be written.
   */
  if (order.rehearsal) return;
  // On the settling transaction's own connection: one that waits for a
  // second from the pool while it is open is how the pool runs dry.
  const settings = await settingsFor(order.organizationId, tx);
  if (!settings.postToLedger) return;
  if (await alreadyPosted(order.organizationId, `shop-order:${order.id}`, tx)) {
    return;
  }

  const [received, income, owed, given, fees, serviceCharges] =
    await Promise.all([
      // What the processor kept comes out of the card money, not the till's.
      tenderLines(
        order,
        order.totalCents - feeCents,
        "debitCents",
        cardCents === undefined ? undefined : cardCents - feeCents,
        reliefCents,
        tx,
      ),
      ensureAccount(order.organizationId, CORE_ACCOUNTS.salesIncome, tx),
      taxCredits(order, tx),
      order.discountCents > 0
        ? ensureAccount(order.organizationId, CORE_ACCOUNTS.salesDiscounts, tx)
        : Promise.resolve(null),
      feeCents > 0
        ? ensureAccount(order.organizationId, CORE_ACCOUNTS.paymentFees, tx)
        : Promise.resolve(null),
      order.serviceChargeCents > 0
        ? ensureAccount(order.organizationId, CORE_ACCOUNTS.serviceCharges, tx)
        : Promise.resolve(null),
    ]);

  /*
   * Delivery charged to a customer is income too — it is money the business
   * took — so it rides with the goods rather than netting off a cost.
   *
   * Derived from the total rather than added up from the stored subtotal and
   * shipping, because those two are presentation figures and only add up to
   * the sale in the one arrangement this was first written against. A shop
   * quoting gross stores a subtotal net of the tax on the *undiscounted*
   * goods while storing the tax on the discounted ones; a free-delivery code
   * takes its amount off the stored shipping and counts it in the stored
   * discount, so adding them subtracts it twice. Either way the entry came
   * out unbalanced and threw — after the order had been marked paid, which
   * meant the provider's retry found nothing to do and the confirmation, the
   * download links and the books were all lost together.
   *
   * What money went where does not depend on how the figures are displayed:
   * the customer paid the total, the tax in it is owed to an authority, and
   * the discount is income given away. So gross income is the rest.
   */
  /*
   * And a service charge comes out of that, into its own account.
   *
   * It is income, so it is inside the total and outside the tax exactly as the
   * goods are — but it is revenue for service rather than for what was sold, and
   * an owner reading a month wants to see which is which. Subtracted here rather
   * than left in Sales, because the line below credits it separately.
   */
  const serviceChargeCents = order.serviceChargeCents;
  const income_ =
    order.totalCents -
    order.taxCents +
    order.discountCents -
    serviceChargeCents;

  /*
   * In the books' own currency, which is not always the sale's.
   *
   * A shop with a region priced in euros sells in euros, and this posted
   * `totalCents` straight — so euro cents went into a dollar ledger as dollars
   * and every report built on it was wrong by the exchange rate. The rate is
   * fixed on the order when it is placed; `postingsInBase` converts the whole
   * entry at once and keeps it balanced, because seven separate roundings do not
   * have to agree and `postJournalEntry` throws on an entry that does not add up.
   *
   * At par it hands the lines straight back, so a shop selling in one currency
   * posts exactly what it always did.
   */
  await postJournalEntry(
    order.organizationId,
    `Shop order ${order.number}`,
    `shop-order:${order.id}`,
    postingsInBase(
      [
        ...received,
        ...(fees ? [{ accountId: fees, debitCents: feeCents }] : []),
        ...(given
          ? [{ accountId: given, debitCents: order.discountCents }]
          : []),
        { accountId: income, creditCents: income_ },
        ...(serviceCharges && serviceChargeCents > 0
          ? [{ accountId: serviceCharges, creditCents: serviceChargeCents }]
          : []),
        ...(order.taxCents > 0
          ? owed.map((o) => ({ accountId: o.accountId, creditCents: o.cents }))
          : []),
      ],
      order.rateMicro,
    ),
    undefined,
    tx ? { tx } : undefined,
  );

  /*
   * And where the sale happened, which the tax returns read.
   *
   * The order has carried `taxCountry`, `taxRegion`, `taxBasis` and
   * `taxEvidence` since the column was added, and the comment above them
   * says why: "a VAT return that cannot say which member state a supply
   * belongs to is a return that cannot be filed". Nothing wrote them into
   * `sale_places`, which is where the returns actually look.
   *
   * `recordSalePlace` had one caller in the whole product, on the invoice
   * path, and the shop posts straight to the ledger without raising an
   * invoice — so every shop order reached the OSS return with no place and
   * was dropped from it. The till inherits it, because a counter sale is a
   * shop order. Found on 2026-09-28 by comparing what the site claims to
   * what the code does.
   *
   * After the entry, deliberately: the place describes a posted sale, and
   * a place recorded for an entry that then failed to post would be a
   * supply in the return with nothing behind it. Upserted, so the retry a
   * payment webhook causes leaves one row rather than a violation.
   *
   * An order with no country records nothing rather than guessing. That is
   * the state the returns already handle, and they say so on the screen —
   * "N sales could not be placed" is an incomplete return that admits it,
   * which is worth more than a complete one that is wrong.
   */
  if (order.taxCountry) {
    await recordSalePlace(
      order.organizationId,
      `shop-order:${order.id}`,
      {
        country: order.taxCountry,
        region: order.taxRegion,
        basis: (order.taxBasis ?? "delivery") as PlaceBasis,
        evidence: order.taxEvidence ?? undefined,
      },
      tx,
    );
  }
}

/**
 * The mirror of the sale, discount included.
 *
 * `upTo` is how much of the sale will have been refunded once this posting
 * lands, and it is what names the entry. The source key used to be the
 * *amount* — `shop-refund:<order>:<amount>` — which is unique while a sale is
 * refunded once and collides the moment two parts are equal: three refunds of
 * 333, 333 and 334 posted twice and the books were short by 333, with no
 * refusal anywhere because `alreadyPosted` is meant to be a quiet skip.
 *
 * A running total cannot repeat, because it only ever goes up. Same family as
 * the release script's `git describe` and the notes' previous-tag lookup: a
 * derivation that is only ambiguous in the case nobody tests.
 */
async function postRefund(
  order: Order,
  /** The goods already refunded before this part, at the price of the goods. */
  goodsBefore: number,
  amountCents: number,
  upTo: number,
  cardCents?: number,
  reliefCents?: number,
): Promise<void> {
  // Refunding a rehearsal is part of the rehearsal. Nothing was posted going
  // out, so nothing comes back.
  if (order.rehearsal) return;
  const settings = await settingsFor(order.organizationId);
  if (!settings.postToLedger) return;
  const source = `shop-refund:${order.id}:${upTo}`;
  if (await alreadyPosted(order.organizationId, source)) return;

  /*
   * A partial refund is apportioned: refunding half an order refunds half its
   * tax, or the Tax Payable balance keeps money the business gave back.
   *
   * And apportioned along the running total, as the goods are above. Each part
   * rounded on its own drifted: an order carrying 100 of tax refunded in three
   * thirds took back 33, 33 and 33, and a cent stayed in Tax Payable for a
   * sale that no longer existed. The step between two running shares cannot
   * lose one.
   */
  const upToGoods = (whole: number, goods: number) =>
    order.totalCents > 0 ? mulDivRound(whole, goods, order.totalCents) : whole;
  const stepOf = (whole: number) =>
    upToGoods(whole, goodsBefore + amountCents) - upToGoods(whole, goodsBefore);
  const taxCents = stepOf(order.taxCents);
  const discountCents = stepOf(order.discountCents);
  const incomeCents = amountCents - taxCents + discountCents;

  const [paidBack, income, owed, given] = await Promise.all([
    // Out of where it went in: the card part back through the processor.
    tenderLines(order, amountCents, "creditCents", cardCents, reliefCents),
    ensureAccount(order.organizationId, CORE_ACCOUNTS.salesIncome),
    // Back off the same taxes the sale was owed on, in proportion.
    taxCredits(order),
    discountCents > 0
      ? ensureAccount(order.organizationId, CORE_ACCOUNTS.salesDiscounts)
      : Promise.resolve(null),
  ]);

  // The same rate the sale was posted at, so a refund reverses what was
  // recorded rather than what today's rate would have made of it.
  await postJournalEntry(
    order.organizationId,
    `Refund of ${order.number}`,
    source,
    postingsInBase(
      [
        { accountId: income, debitCents: incomeCents },
        ...(taxCents > 0
          ? apportion(
              taxCents,
              owed.map((o) => o.cents),
            )
              .map((cents, i) => ({
                accountId: owed[i]?.accountId as string,
                debitCents: cents,
              }))
              .filter((line) => line.debitCents !== 0)
          : []),
        ...(given ? [{ accountId: given, creditCents: discountCents }] : []),
        ...paidBack,
      ],
      order.rateMicro,
    ),
  );
}

/** Counted when money arrives, never when a checkout opens. */
async function countRedemption(order: Order, tx?: LedgerTx): Promise<void> {
  if (!order.discountCode) return;
  await (tx ?? db)
    .update(shopDiscounts)
    .set({ redemptions: sql`${shopDiscounts.redemptions} + 1` })
    .where(
      and(
        eq(shopDiscounts.organizationId, order.organizationId),
        eq(shopDiscounts.code, order.discountCode),
      ),
    );
}

/** Issues a time-limited download for every digital line. */
async function fulfilDigital(order: Order, tx?: LedgerTx): Promise<void> {
  const lines = await (tx ?? db)
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));

  const digital = lines.filter((l) => l.fileKey);
  if (digital.length === 0) return;

  for (const line of digital) {
    if (!line.variantId) continue;
    await (tx ?? db).insert(shopDownloads).values({
      organizationId: order.organizationId,
      orderId: order.id,
      variantId: line.variantId,
      token: newToken(),
      // A week is long enough for somebody to find the email and short enough
      // that a forwarded link stops working.
      expiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
      maxDownloads: 10,
    });
  }

  // Nothing physical: the order is complete the moment it is paid for.
  if (digital.length === lines.length) {
    await db
      .update(shopOrders)
      .set({ fulfillmentStatus: "fulfilled", status: "fulfilled" })
      .where(eq(shopOrders.id, order.id));
  }
}

/**
 * A buyer becomes a contact, so a sale shows up where the business looks —
 * and, once it does, a portal token is minted for them so a link any module
 * later sends them (a subscription notice, an invoice) opens onto a page
 * that already knows about this order too. Exported so a backfill can reuse
 * the exact same matching and minting for orders that predate this.
 */
export async function linkContact(order: Order): Promise<string | null> {
  /*
   * The one thing `null` means: there was no address to match on. It used to
   * mean that *and* "the insert came back empty", which are different enough
   * that the backfill below skipping an order tells you nothing about which
   * happened — and the only place anybody looks is that skip.
   */
  if (!order.email) return null;

  /*
   * Every address the contact has, folded on both sides.
   *
   * Nothing lowercases what a buyer types at checkout, so this column holds
   * `Jane@Example.com` as often as not, and `=` against a contact record an
   * operator typed differently matched nobody. Worse, it read the primary
   * column alone: a customer who bought from their work address became a
   * second contact, and merging the two turned the address on a year of
   * orders into a secondary, so the orders silently left the person's record.
   */
  const [existing] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, order.organizationId),
        contactHasEmail(order.email),
      ),
    )
    .limit(1);

  const contact =
    existing ??
    (
      await db
        .insert(schema.contacts)
        .values({
          organizationId: order.organizationId,
          name: order.customerName ?? order.email,
          email: order.email,
          kind: "person",
        })
        .returning()
    )[0];
  if (!contact) throw new Error("contact insert returned no row");

  await ensurePortalToken(contact);

  await db.insert(schema.activities).values({
    organizationId: order.organizationId,
    contactId: contact.id,
    type: "note",
    body: `Bought from the shop (order ${order.number})`,
    occurredAt: new Date(),
  });
  return contact.id;
}

/**
 * Whose order this is, where somebody said rather than an address matched.
 *
 * A counter sale has no email to match a contact on, so `linkContact` never
 * finds anybody for it. The till knows: a delivery is rung against a name, and
 * that name is a CRM contact the person at the counter picked or made. Written
 * onto the order so the sale shows on that person's record like any web order.
 *
 * Only a contact of this business, and only onto an order nobody has claimed
 * yet — an order already somebody's is not reassigned from a till.
 */
export async function setOrderContact(
  orgId: string,
  orderId: string,
  contactId: string,
): Promise<boolean> {
  const [contact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        eq(schema.contacts.id, contactId),
      ),
    )
    .limit(1);
  if (!contact) return false;
  const [set] = await db
    .update(shopOrders)
    .set({ contactId })
    .where(
      and(
        eq(shopOrders.organizationId, orgId),
        eq(shopOrders.id, orderId),
        sql`${shopOrders.contactId} is null`,
      ),
    )
    .returning({ id: shopOrders.id });
  return Boolean(set);
}

/** Puts back what a cancelled order was holding. */
export async function releaseStock(
  order: Order,
  on: Executor = db,
): Promise<void> {
  const lines = await on
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));
  for (const line of lines) {
    if (line.variantId) {
      await returnStock(line.variantId, line.id, line.quantity, on);
    }
  }
}

/** Marks the basket done, so it cannot be edited after it was paid for. */
export async function closeCheckout(checkout: Checkout): Promise<void> {
  await db
    .update(shopCheckouts)
    .set({ completedAt: new Date() })
    .where(eq(shopCheckouts.id, checkout.id));
}

/**
 * Goods leaving the business.
 *
 * A warehouse packs a parcel; a counter hands the thing over. Both are the same
 * event to the stock count, and this is where it is written down — placing the
 * order only *claimed* the goods, because they were still on the shelf.
 *
 * It lives here rather than inside the route it grew in because the till needs
 * it too. A counter sale that never fulfilled left stock allocated for ever: the
 * shelf had four candles, the report said eight, and no amount of counting them
 * would have reconciled the two.
 *
 * `notify` is the part a counter turns off. "Your order has been despatched" is
 * a strange thing to email somebody who is standing in front of you holding it —
 * and the till has no address for them anyway.
 */
export async function fulfil(
  orgId: string,
  orderId: string,
  opts: {
    /** Nothing named means everything still outstanding. */
    lines?: { lineId: string; quantity: number }[];
    carrier?: string | null;
    trackingNumber?: string | null;
    trackingUrl?: string | null;
    userId?: string | null;
    notify?: boolean;
  } = {},
): Promise<
  | { error: string; status: 404 | 409 | 400 }
  | {
      fulfillment: typeof shopFulfillments.$inferSelect | undefined;
      complete: boolean;
    }
> {
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(
      and(eq(shopOrders.id, orderId), eq(shopOrders.organizationId, orgId)),
    )
    .limit(1);
  if (!order) return { error: "not found", status: 404 };
  if (order.status === "pending") {
    return { error: "that order has not been paid for", status: 409 };
  }

  const lines = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));

  // Nothing named means all of what is left, which is what somebody packing a
  // single box means by "fulfil".
  const wanted =
    opts.lines ??
    lines.map((l) => ({ lineId: l.id, quantity: l.quantity - l.fulfilledQty }));

  const sending = wanted.filter((w) => {
    const line = lines.find((l) => l.id === w.lineId);
    return (
      line && w.quantity > 0 && w.quantity <= line.quantity - line.fulfilledQty
    );
  });
  if (sending.length === 0) {
    return { error: "there is nothing left to send", status: 400 };
  }

  /*
   * Each line claimed in the statement that counts it, with the record of the
   * parcel in the same transaction.
   *
   * Checked above against a read and then written as "read plus this many",
   * two presses of Fulfil both passed, both wrote, and both shipped the line:
   * the shelf went down twice and the cost of the sale was posted twice. Now
   * the count only moves while what is sent still fits in what was ordered,
   * and a press that finds nothing left to claim records no parcel.
   */
  const claimed = await db.transaction(async (tx) => {
    const got: { lineId: string; quantity: number; finished: boolean }[] = [];
    for (const line of sending) {
      const [row] = await tx
        .update(shopOrderLines)
        .set({
          fulfilledQty: sql`${shopOrderLines.fulfilledQty} + ${line.quantity}`,
        })
        .where(
          and(
            eq(shopOrderLines.id, line.lineId),
            eq(shopOrderLines.orderId, order.id),
            sql`${shopOrderLines.fulfilledQty} + ${line.quantity} <= ${shopOrderLines.quantity}`,
          ),
        )
        .returning({
          fulfilledQty: shopOrderLines.fulfilledQty,
          quantity: shopOrderLines.quantity,
        });
      if (row) {
        got.push({
          lineId: line.lineId,
          quantity: line.quantity,
          finished: row.fulfilledQty >= row.quantity,
        });
      }
    }
    if (got.length === 0) return null;
    const [made] = await tx
      .insert(shopFulfillments)
      .values({
        organizationId: orgId,
        orderId: order.id,
        lines: got.map(({ lineId, quantity }) => ({ lineId, quantity })),
        carrier: opts.carrier?.trim() || null,
        trackingNumber: opts.trackingNumber?.trim() || null,
        trackingUrl: opts.trackingUrl?.trim() || null,
      })
      .returning();
    return { fulfillment: made, got };
  });
  if (!claimed) {
    return { error: "that has just been sent by somebody else", status: 409 };
  }
  const { fulfillment } = claimed;

  /*
   * The moment the count actually changes.
   *
   * Only when the line is finished. A part-shipment leaves the rest claimed,
   * which is what a picker packing the other two tomorrow needs to still be
   * true. Only one claim can finish a line, so only one ships it.
   */
  for (const line of claimed.got) {
    if (line.finished) await shipAllocated(orgId, line.lineId, order.number);
  }

  const after = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));
  const complete = after.every((l) => l.fulfilledQty >= l.quantity);

  await db
    .update(shopOrders)
    .set({
      fulfillmentStatus: complete ? "fulfilled" : "partial",
      status: complete ? "fulfilled" : order.status,
    })
    .where(eq(shopOrders.id, order.id));

  await note(
    order,
    "fulfilled",
    complete ? "Everything has been sent" : "Part of the order was sent",
    opts.userId ?? null,
  );

  // Only when the whole order has gone. A buyer who ordered three things does
  // not want three emails as they are packed, and "your order is on its way" is
  // a lie about the two still on the bench.
  if (complete && opts.notify !== false) {
    const shop = await settingsFor(orgId);
    const business = await businessIdentity(orgId);
    await tellTheBuyer(order, (orderUrl) =>
      orderDespatchedEmail({
        number: order.number,
        businessName: shop.name ?? undefined,
        carrier: fulfillment?.carrier,
        tracking: fulfillment?.trackingNumber,
        orderUrl,
        business,
        sentrelloCredit: true,
      }),
    );
  }

  return { fulfillment, complete };
}

/**
 * Orders that were never paid for, letting go of the stock they were holding.
 *
 * The order is written *before* the buyer is sent to pay, which is the right way
 * round: an order with no payment is a far better failure than a payment with no
 * order. Placing it claims the stock, so the shelf cannot be sold out from under
 * somebody who is mid-checkout.
 *
 * What nothing did was let go. A buyer who closes the tab — much the commonest
 * end to a checkout — leaves a pending order holding its goods for ever. Four of
 * them held every candle a shop had: the shelf said four, the till said none,
 * and both were telling the truth about different things. Cancelling a payment
 * releases stock and always did; *not finishing one* had no path at all.
 *
 * **Three days, and the number matters.** A card redirect resolves in minutes,
 * but a bank debit can take days to clear and its order must still be sitting
 * there when it does. Anything shorter cancels sales that were going to happen.
 * A processor's own checkout session has expired long before this, so an order
 * this old cannot still be paid by the route that created it.
 */
export async function expireUnpaidOrders(
  olderThanHours = 72,
  now = new Date(),
): Promise<{ cancelled: number; rescued: number }> {
  const cutoff = new Date(now.getTime() - olderThanHours * 3600_000);
  const stale = await db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.status, "pending"),
        lt(shopOrders.placedAt, cutoff),
        // Nothing has been taken. A part payment is a conversation with a
        // customer, not a row for a nightly job to tidy away.
        eq(shopOrders.paidCents, 0),
      ),
    );

  let rescued = 0;
  let cancelled = 0;

  for (const order of stale) {
    /*
     * Ask the processor before cancelling anything it might have taken money
     * for.
     *
     * A webhook can be missed. It can be sent to an endpoint that is not
     * subscribed to that kind of event, delivered while an instance is
     * restarting, or refused because a signing secret was rotated. In every one
     * of those cases the customer has paid and this order still says pending —
     * and cancelling it is the worst thing this product can do: the money is
     * gone, the goods go back on the shelf, and nobody is told.
     *
     * It happened. An in-page payment was made, the webhook was not subscribed
     * to the event that announces one, and the order sat pending waiting for
     * this job to throw it away.
     *
     * So the processor is asked, and it is the authority. A payment it confirms
     * is applied late rather than lost.
     */
    if (order.providerReference) {
      const confirmed = await confirmWithProcessor(order);
      if (confirmed) {
        rescued++;
        continue;
      }
    }

    /*
     * Still pending and unpaid at the moment of writing, not only when it was
     * read — and the stock goes back in the same commit.
     *
     * The list above is minutes old by now, and the processor was just asked
     * about this very order: a webhook settling it in between was cancelled
     * over by id alone, a paid order marked cancelled with its goods back on
     * the shelf. And the release ran first, on its own: a run that stopped
     * between the two left the order pending with nothing held, for the next
     * night to release a second time — which a presale's promised count takes
     * off twice.
     */
    const released = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(shopOrders)
        .set({ status: "cancelled", cancelledAt: now })
        .where(
          and(
            eq(shopOrders.id, order.id),
            eq(shopOrders.status, "pending"),
            eq(shopOrders.paidCents, 0),
          ),
        )
        .returning({ id: shopOrders.id });
      if (!claimed) return false;
      await releaseStock(order, tx);
      return true;
    });
    if (!released) continue;
    cancelled++;
    // Said in the order's own history, because a business looking at a
    // cancelled order deserves to know who cancelled it and why. Nobody did:
    // the payment never arrived, and the processor agreed when asked.
    await note(order, "cancelled", "No payment arrived, so it was released");
  }

  return { cancelled, rescued };
}

/**
 * One last question to the processor: was this actually paid?
 *
 * Answers false for anything it cannot establish — no connection, no provider,
 * a reference the processor does not recognise. False means the order is
 * cancelled, which is the right way round: an order wrongly cancelled is a
 * conversation, and an order wrongly left holding stock is a shelf nobody can
 * trust.
 *
 * Applied through `applyPaymentEvent` rather than by writing the row here, so a
 * payment found this way posts the same journal entry, sends the same
 * confirmation and is checked against the same amount as one that arrived on
 * time. There is no second path for money.
 */
async function confirmWithProcessor(order: Order): Promise<boolean> {
  try {
    const account = await activeAccount(order.organizationId);
    if (!account) return false;
    const provider = providerFrom(account);
    if (!provider.confirmPaid || !order.providerReference) return false;

    const said = await provider.confirmPaid(order.providerReference);
    if (!said.paid) return false;

    const applied = await applyPaymentEvent(
      order.organizationId,
      {
        reference: order.id,
        status: "paid",
        // Keyed on the order, so this can be tried every night without ever
        // posting the same payment twice.
        eventId: `swept:${order.id}`,
        amountCents: said.amountCents,
        feeCents: said.feeCents,
      },
      provider,
    );
    return applied.applied;
  } catch {
    // A processor that cannot be reached has not said the order was paid, and
    // guessing either way is worse than waiting for the next run.
    return false;
  }
}

/**
 * One order and its lines, for a document somebody keeps.
 *
 * The till needs this and cannot have it any other way. A receipt must state
 * what was sold, at what price, and the tax on each line at the rate it was
 * actually charged — and all of that lives in Shop's rows, because a counter
 * sale *is* a Shop order. Reading those tables from the till would be the
 * plugin picking at internals nobody promised; this is the promise.
 *
 * Read-only and organization-scoped. Nothing here writes, and an order
 * belonging to another business is not found rather than refused.
 */
export async function orderWithLines(
  orgId: string,
  orderId: string,
): Promise<{
  order: Order;
  lines: (typeof shopOrderLines.$inferSelect)[];
} | null> {
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(
      and(eq(shopOrders.id, orderId), eq(shopOrders.organizationId, orgId)),
    )
    .limit(1);
  if (!order) return null;

  const lines = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));
  return { order, lines };
}

/**
 * What one line of a sale is worth in the money the customer handed over.
 *
 * Two figures again, and the same reason as everywhere else in this file: the
 * books hold the price of the goods and the customer handed over something
 * else. A sale of 2000 with 400 off was paid at 1600, so "one of the two
 * coffees" is 800 to give back and not 1000.
 *
 * Apportioned by line *value*, which is the only basis that is available and
 * right: tax and discount were applied to the sale as a whole, and the Shop
 * apportions both from whatever amount a refund names. So naming a line's share
 * of what was paid carries its share of the tax with it, without this having to
 * know whether the shop prices gross or net.
 *
 * **Cumulative**, so the shares of a line sum to the line and the lines sum to
 * the sale. One of three at 1000 is 333, two is 667 — not 333 twice and a penny
 * adrift.
 */
export async function lineShare(
  orgId: string,
  orderId: string,
  lineId: string,
): Promise<{
  lineId: string;
  variantId: string | null;
  name: string;
  quantity: number;
  /**
   * What the first `units` of this line come to, cumulatively.
   *
   * Differenced by the caller — `upTo(already + n) - upTo(already)` — so
   * successive partial refunds of one line sum to the line exactly and the
   * lines sum to the sale.
   */
  upTo: (units: number) => number;
  /** All of it, for a screen that offers the whole line. */
  wholeLine: number;
} | null> {
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(
      and(eq(shopOrders.id, orderId), eq(shopOrders.organizationId, orgId)),
    )
    .limit(1);
  if (!order) return null;

  const lines = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, order.id));
  const line = lines.find((l) => l.id === lineId);
  if (!line) return null;

  const paid = order.paidCents > 0 ? order.paidCents : order.totalCents;
  const value = lines.reduce((n, l) => n + l.quantity * l.unitPriceCents, 0);

  /*
   * A fixed partition of what was paid, assigned by a stable order over the
   * lines, and read as the difference of two running totals.
   *
   * The first version rounded each line on its own, and the shares then did not
   * sum to the sale: three lines of 1000 on a sale paid at 2500 came out 833
   * each and left a penny unrefundable for ever — so the sale never reached
   * "fully refunded" and its discount never reversed. Which is the lesson this
   * repository had written down the same day and I had not applied here.
   *
   * Ordered by line id, because the order has to be the same on every call and
   * the row order of a select is not. What the ordering decides is only which
   * line gets the odd penny.
   */
  const ordered = [...lines].sort((a, b) => a.id.localeCompare(b.id));
  const before = ordered
    .slice(
      0,
      ordered.findIndex((l) => l.id === line.id),
    )
    .reduce((n, l) => n + l.quantity * l.unitPriceCents, 0);
  const upTo = (units: number) =>
    value > 0
      ? Math.round((paid * (before + units * line.unitPriceCents)) / value)
      : 0;
  const atStart = upTo(0);

  return {
    lineId: line.id,
    variantId: line.variantId,
    name: line.name,
    quantity: line.quantity,
    /**
     * What the first `units` of this line come to, cumulatively.
     *
     * The caller differences two of these — `upTo(already + n) - upTo(already)`
     * — so successive partial refunds of one line sum to the line exactly, and
     * the lines sum to the sale.
     */
    upTo: (units: number) => {
      const n = Math.max(0, Math.min(Math.trunc(units), line.quantity));
      return upTo(n) - atStart;
    },
    /** All of it: what the whole line comes to. */
    wholeLine: upTo(line.quantity) - atStart,
  };
}

/**
 * Put one line's goods back on the shelf.
 *
 * Whole line only, and that is the primitive rather than a choice: an
 * allocation is a claim keyed by line and stock row, and `release` drops all of
 * a line's. There is no third of a claim to give back, so refunding one of three
 * returns money and nothing else — said on the screen rather than rounded into
 * a number nobody chose.
 *
 * A shipped line has no allocation left, so this finds none and does nothing.
 * Putting *those* goods back is a receipt with a cost basis behind it, which is
 * a different operation from releasing a claim and is not this one.
 */
export async function releaseLineStock(
  orgId: string,
  orderId: string,
  lineId: string,
): Promise<boolean> {
  const [order] = await db
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(
      and(eq(shopOrders.id, orderId), eq(shopOrders.organizationId, orgId)),
    )
    .limit(1);
  if (!order) return false;

  const [line] = await db
    .select()
    .from(shopOrderLines)
    .where(
      and(eq(shopOrderLines.orderId, order.id), eq(shopOrderLines.id, lineId)),
    )
    .limit(1);
  if (!line?.variantId) return false;

  await returnStock(line.variantId, line.id, line.quantity);
  return true;
}

/**
 * Throw away every rehearsal, and nothing else.
 *
 * An owner who has spent an afternoon learning the till wants the practice gone
 * in one action rather than picked out of a list of real sales. Only rows that
 * say for themselves they were a rehearsal are touched, which is why the flag is
 * written at the moment a basket opens rather than inferred later.
 *
 * Deleted rather than archived. A test order has no accounting behind it — that
 * is the whole of what the flag means — so there is nothing a record of it could
 * reconcile against, and a shop whose order list is half practice is a shop
 * nobody can read. Lines, events and payment rows go with it through their own
 * cascades.
 */
export async function discardRehearsals(
  organizationId: string,
): Promise<{ orders: number; baskets: number }> {
  const gone = await db
    .delete(shopOrders)
    .where(
      and(
        eq(shopOrders.organizationId, organizationId),
        eq(shopOrders.rehearsal, true),
      ),
    )
    .returning({ id: shopOrders.id });

  const baskets = await db
    .delete(shopCheckouts)
    .where(
      and(
        eq(shopCheckouts.organizationId, organizationId),
        eq(shopCheckouts.rehearsal, true),
      ),
    )
    .returning({ id: shopCheckouts.id });

  return { orders: gone.length, baskets: baskets.length };
}
