import { and, db, eq, gte, isNotNull, sql } from "@sentrello/db";
import { postingsInBase } from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  moneyAccount,
  postJournalEntry,
} from "@sentrello/db/ledger";
import { activeAccount, providerFrom } from "./payments";
import { shopOrders } from "./schema-sales";
import { settingsFor } from "./settings";

/**
 * The processing fee that was not there yet when the payment landed.
 *
 * Stripe creates the balance transaction that carries the fee **after** it
 * sends the webhook, so asking at the moment of payment usually finds nothing.
 * That was written down as an accepted gap; the first live payment hit it, so
 * it is not occasional — it is the normal case, and the books were saying a
 * shop received the full order total when the bank would show the total less
 * about three per cent.
 *
 * A sale of $66.30 that cost $2.22 to take is $64.08 in the account. Books
 * that debit Cash the full $66.30 disagree with the statement on every single
 * order, and somebody reconciles the difference by hand forever — which is the
 * exact problem the fee was recorded for.
 *
 * So: come back later and ask again. The correction moves the amount out of
 * cash and into its own expense, which is the same shape the original entry
 * would have had if the number had arrived in time.
 */

/** How far back to look. Beyond this a fee that never arrived never will. */
const DAYS = 7;

/** The entry this correction posts, named so it can be found again. */
const feeSource = (orderId: string) => `shop-fee:${orderId}`;

export interface FeeCatchUp {
  looked: number;
  posted: number;
}

/**
 * Finds paid orders with no fee recorded and asks the provider again.
 *
 * Deliberately narrow: an order is only revisited while it is recent, and only
 * when it was paid through a provider that can be asked. Nothing is guessed —
 * a provider that still has no fee leaves the order exactly as it is, which is
 * the same trade the original code made.
 */
export async function catchUpFees(
  /** One business, for a test. Absent, every business on the instance. */
  onlyOrg?: string,
  now = new Date(),
): Promise<FeeCatchUp> {
  const since = new Date(now.getTime() - DAYS * 24 * 60 * 60 * 1000);
  const candidates = await db
    .select()
    .from(shopOrders)
    .where(
      and(
        eq(shopOrders.feeCents, 0),
        // A rehearsal was never charged, so no processor took a fee out of it.
        // A test-keys payment did report one, and that business keeps its books.
        eq(shopOrders.rehearsal, false),
        gte(shopOrders.placedAt, since),
        isNotNull(shopOrders.providerReference),
        sql`${shopOrders.paidCents} > 0`,
        onlyOrg ? eq(shopOrders.organizationId, onlyOrg) : undefined,
      ),
    );

  let posted = 0;
  // Grouped, because the connection and the settings belong to the business
  // rather than to the order — resolving them per order would ask the same
  // question once per sale.
  const byOrg = new Map<string, typeof candidates>();
  for (const order of candidates) {
    const list = byOrg.get(order.organizationId) ?? [];
    list.push(order);
    byOrg.set(order.organizationId, list);
  }

  for (const [orgId, orders] of byOrg) {
    const settings = await settingsFor(orgId);
    const account = await activeAccount(orgId);
    const provider = account ? providerFrom(account) : null;
    if (!provider?.confirmPaid) continue;

    for (const order of orders) {
      const confirmed = await provider.confirmPaid(
        order.providerReference ?? order.id,
      );
      const fee = confirmed.feeCents;

      // Absent, zero, or bigger than the order: leave it alone. A wrong number
      // in the books is worse than a gap, because nobody would think to check
      // it.
      if (
        !Number.isInteger(fee) ||
        !fee ||
        fee <= 0 ||
        fee > order.totalCents
      ) {
        continue;
      }

      /*
       * The books first, and the fee recorded only once they hold it.
       *
       * This ran the other way round: the fee was written onto the order and
       * the entry posted after. The column is also the re-run guard — the
       * query above only looks at orders with no fee — so a posting that
       * threw left the order saying a fee had been charged, the ledger saying
       * nothing had, and no run that would ever look at it again. The money
       * was gone from the books permanently, which is the one outcome the
       * ledger exists to prevent.
       *
       * Posting first inverts every one of those failures. A throw leaves the
       * order untouched and tomorrow's run picks it up again; an entry that
       * posted and a column write that failed is caught by the `source` check
       * below, which finds the entry already there, skips it, and finishes
       * the job by writing the fee. That is the shape `runDiscounts` has
       * always used, and there is no reason for this to have a second one.
       */
      try {
        await recordFee(orgId, order, fee, settings.postToLedger);
      } catch (err) {
        /*
         * One order's books being shut is not every order's problem. A
         * closed accounting period throws here, and letting it out of the
         * loop abandoned every later sale in every later business until
         * somebody reopened. Nothing is written, so the next run comes back
         * for it.
         */
        console.warn(
          `[shop] could not record the fee on ${order.number}: ${String(err)}`,
        );
        continue;
      }
      posted += 1;
    }
  }

  return { looked: candidates.length, posted };
}

/** The entry and the column, in one commit. */
async function recordFee(
  orgId: string,
  order: { id: string; number: string; rateMicro: number | null },
  fee: number,
  postToLedger: boolean,
): Promise<void> {
  // Reference data, resolved before the transaction opens.
  const accounts = postToLedger
    ? await Promise.all([
        // Out of the processor's balance, which the sale went into — not the
        // till's, which never held it.
        moneyAccount(orgId, { method: "card" }),
        ensureAccount(orgId, CORE_ACCOUNTS.paymentFees),
      ])
    : null;

  /*
   * This ran as two commits, the column first, and that was how a fee could
   * be recorded against an order the books never heard about — the column
   * being also the re-run guard, nothing would ever come back for it. Posting
   * first inverted the failures, and a `source` check picked up the other
   * half: an entry that landed when the column write did not.
   *
   * A transaction removes both halves instead of recovering from them. The
   * entry and the column are two local writes with nothing between them — the
   * provider was already asked, up in the loop — so there is no reason for
   * them to be two commits, and no half-state left for a guard to find. The
   * candidate query's `feeCents = 0` remains the re-run guard it always was.
   *
   * The entry is its own rather than an edit of the sale's: the original
   * debited Cash the whole total because the fee was not known yet, and a
   * ledger that rewrites history cannot be reconciled against a statement
   * somebody printed yesterday.
   */
  await db.transaction(async (tx) => {
    if (accounts) {
      const [cash, fees] = accounts;
      await postJournalEntry(
        orgId,
        `Processing fee on ${order.number}`,
        feeSource(order.id),
        /*
         * In the books' currency, at the rate the sale was posted at.
         *
         * The fee comes back from the processor in the currency the customer
         * was charged, so a euro sale's fee is in euros while the ledger is
         * not. Two equal lines convert to two equal lines, so there is no
         * residual here — it goes through the same helper anyway, because the
         * one that does not is the one somebody forgets.
         */
        postingsInBase(
          [
            { accountId: fees, debitCents: fee },
            { accountId: cash, creditCents: fee },
          ],
          order.rateMicro,
        ),
        undefined,
        { tx },
      );
    }
    await tx
      .update(shopOrders)
      .set({ feeCents: fee })
      .where(eq(shopOrders.id, order.id));
  });
}
