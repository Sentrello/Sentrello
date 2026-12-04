import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq } from "@sentrello/db";
import { activePaymentAccount } from "@sentrello/db/payments";
import {
  type ModuleContext,
  type PaymentProvider,
  providerFromAccount,
} from "@sentrello/module-sdk";
import { reliefFor } from "./adjustments";
import type { ModuleOnly } from "./helpers";
import { readerForTerminal } from "./readers";
import { collections, tickets } from "./schema";
import { shop } from "./shop-api";

/**
 * Taking the money on the reader the till drives.
 *
 * Server-driven, and that is the decision the rest of this file follows from.
 * The processor's browser SDK needs the tablet awake and on the same network
 * as the reader, and a sale in flight dies with the tab. This is one call out
 * from the instance, and the processor reaches the reader — so a till can lock
 * its screen mid-sale and the payment carries on, and an instance behind a
 * shop's router needs no address anybody can reach it on.
 *
 * **Nothing here settles a sale.** It asks a reader for money and reports what
 * happened. The sale is settled by the tender route, the way every other sale
 * is, which is what keeps one path to the books instead of two.
 */

export async function providerFor(
  organizationId: string,
): Promise<PaymentProvider | null> {
  const account = await activePaymentAccount(organizationId);
  return account ? providerFromAccount(account) : null;
}

/**
 * What this ticket is worth right now, before the order exists.
 *
 * The tender works this out from the placed order; a reader has to be told a
 * figure before anything is placed. The two are meant to agree and all but
 * always will — and the tender checks rather than trusting it, because the
 * gap between "all but always" and "always" is money taken off a stranger's
 * card.
 */
async function dueNow(
  organizationId: string,
  ticket: typeof tickets.$inferSelect,
): Promise<number | null> {
  if (!ticket.checkoutToken) return null;
  const checkout = await shop().checkoutByToken(
    organizationId,
    ticket.checkoutToken,
  );
  if (!checkout) return null;
  const view = await shop().viewCheckout(checkout);
  if (!view) return null;
  const relief = await reliefFor(organizationId, ticket.id);
  return view.totals.totalCents - relief.discountCents - relief.compCents;
}

/**
 * The attempt still in flight for this ticket, if there is one.
 *
 * Exported as `liveCollectionFor` because the line routes ask it too: a ticket
 * cannot grow while a reader is holding a figure for it.
 */
export async function liveCollectionFor(
  organizationId: string,
  ticketId: string,
) {
  const [row] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.organizationId, organizationId),
        eq(collections.ticketId, ticketId),
        eq(collections.status, "waiting"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The attempt the tender should settle against, if the money is there.
 *
 * Exported because the tender asks this and nothing else: it needs the amount
 * that was actually taken and the reference to record, and it needs to be told
 * nothing when no reader was involved.
 */
export async function collectedFor(
  organizationId: string,
  ticketId: string,
): Promise<typeof collections.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.organizationId, organizationId),
        eq(collections.ticketId, ticketId),
        eq(collections.status, "paid"),
      ),
    )
    .orderBy(desc(collections.settledAt))
    .limit(1);
  return row ?? null;
}

export function registerCollect(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
): void {
  /**
   * Ask the reader for the money.
   *
   * `pos:sell`, because this is a counter shift's job and not a manager's —
   * the permission that already governs taking money is the one that governs
   * asking a machine to.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/collect",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const [ticket] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            eq(tickets.id, c.req.param("id")),
          ),
        )
        .limit(1);
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (ticket.status !== "open") {
        return c.json({ error: "that sale is already closed" }, 409);
      }

      /*
       * Already asking. Returned rather than refused, because the honest cause
       * is a cashier pressing twice or a screen that reloaded — and the right
       * answer to both is the attempt that is already running, not a second
       * authorisation on the same card.
       */
      const already = await liveCollectionFor(organizationId, ticket.id);
      if (already) return c.json({ collection: already });

      if (!ticket.terminalId) {
        return c.json(
          { error: "this till has no name, so it has no reader" },
          409,
        );
      }
      const readerId = await readerForTerminal(
        organizationId,
        ticket.terminalId,
      );
      if (!readerId) {
        return c.json(
          { error: "no card reader is paired with this till" },
          409,
        );
      }

      const amountCents = await dueNow(organizationId, ticket);
      if (amountCents === null) {
        return c.json({ error: "there is nothing on this sale yet" }, 409);
      }
      if (amountCents <= 0) {
        return c.json({ error: "there is nothing left to pay" }, 409);
      }

      /*
       * A rehearsal may not touch a live reader.
       *
       * This is the one thing a sandbox cannot pretend: a card machine charges
       * whatever card is presented, because the money is the processor's affair
       * and not ours. Practising on a live reader would take real money from a
       * real card and post nothing against it — the worst outcome in the
       * product, reached by somebody who believed the screen.
       *
       * So the rehearsal is refused and told what to do about it: the processor
       * has its own test mode, in its own settings, and that is what makes a
       * reader safe to practise on.
       */
      const account = await activePaymentAccount(organizationId);
      if (ticket.sandbox && account && account.mode !== "test") {
        return c.json(
          {
            error:
              "this till is rehearsing and the card reader is live — put the processor in test mode first, or take this one as cash",
          },
          409,
        );
      }

      const provider = await providerFor(organizationId);
      if (!provider?.collectOnReader) {
        return c.json({ error: "no card processor is connected" }, 409);
      }
      const { currency } = await shop().settingsFor(organizationId);

      /*
       * The row first, then the reader.
       *
       * In that order on purpose: the unique index allows one live attempt per
       * ticket, so writing first is what makes two cashiers pressing at once
       * into one authorisation rather than two. A row with no reader asked is
       * recoverable; a reader asked with no row is money nobody can find.
       */
      let attempt: typeof collections.$inferSelect | undefined;
      try {
        [attempt] = await db
          .insert(collections)
          .values({
            organizationId,
            ticketId: ticket.id,
            readerId,
            amountCents,
          })
          .returning();
      } catch {
        const other = await liveCollectionFor(organizationId, ticket.id);
        if (other) return c.json({ collection: other });
        throw new Error("the attempt could not be recorded");
      }
      if (!attempt) return c.json({ error: "could not start" }, 500);

      const started = await provider.collectOnReader({
        readerId,
        amountCents,
        currency,
        // The attempt's own id, so the processor recognises a retry of this
        // exact ask rather than treating it as a second sale.
        idempotencyKey: attempt.id,
        description: `Ticket ${ticket.number}`,
      });

      const [saved] = await db
        .update(collections)
        .set({
          reference: started.reference || null,
          status: started.status === "failed" ? "failed" : "waiting",
          message: started.message ?? null,
          ...(started.status === "failed" ? { settledAt: new Date() } : {}),
        })
        .where(eq(collections.id, attempt.id))
        .returning();
      return c.json({ collection: saved });
    },
  );

  /** Where it has got to. The till asks until this stops saying `waiting`. */
  ctx.app.get(
    "/api/pos/tickets/:id/collect",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      const ticketId = c.req.param("id");

      const attempt = await liveCollectionFor(organizationId, ticketId);
      if (!attempt) {
        /*
         * Nothing live. A settled one is what the tender wants, and a till
         * reloading mid-sale needs to find it rather than start again.
         *
         * And whether this till has a reader at all, so a shop without one
         * never sees a button that can only refuse.
         */
        const [ticket] = await db
          .select({ terminalId: tickets.terminalId })
          .from(tickets)
          .where(
            and(
              eq(tickets.organizationId, organizationId),
              eq(tickets.id, ticketId),
            ),
          )
          .limit(1);
        return c.json({
          collection: await collectedFor(organizationId, ticketId),
          reader: ticket?.terminalId
            ? (await readerForTerminal(organizationId, ticket.terminalId)) !==
              null
            : false,
        });
      }

      const provider = await providerFor(organizationId);
      if (!provider?.readerPayment) return c.json({ collection: attempt });

      const now = await provider.readerPayment(attempt.readerId);
      if (now.status === "waiting") return c.json({ collection: attempt });

      /*
       * Asked of the processor before it is believed.
       *
       * A reader reporting success is the device saying so. `confirmPaid` is
       * the processor saying the money is there and for how much, which is the
       * standard the Shop already holds every other payment to — and this is
       * the one place a till could have been talked into skipping it.
       */
      /*
       * And about this sale's own payment. A reader is shared hardware, and
       * what it reports is whatever it last did — another till's tap, or a
       * payment started elsewhere. The intent opened for this attempt is the
       * reference; a reader busy with a different one has said nothing about
       * ours, and its "paid" took the other payment's money and figure as
       * this sale's.
       */
      const reference = attempt.reference || now.reference;
      if (now.reference && reference && now.reference !== reference) {
        return c.json({ collection: attempt });
      }
      let paid = now.status === "paid";
      let takenCents = attempt.amountCents;
      if (paid) {
        // Unconfirmable is unconfirmed: no reference or no way to ask leaves
        // the device's word, which is the thing this refuses to settle on.
        const confirmed =
          reference && provider.confirmPaid
            ? await provider.confirmPaid(reference)
            : { paid: false };
        paid = confirmed.paid;
        if (confirmed.amountCents !== undefined) {
          takenCents = confirmed.amountCents;
        }
      }

      const [saved] = await db
        .update(collections)
        .set({
          status: paid ? "paid" : "failed",
          reference: reference || null,
          amountCents: takenCents,
          message: paid ? null : (now.message ?? "the card was not taken"),
          settledAt: new Date(),
        })
        // Only while it is still waiting: a cancel pressed a moment ago has
        // already answered, and so has another poll.
        .where(
          and(
            eq(collections.id, attempt.id),
            eq(collections.status, "waiting"),
          ),
        )
        .returning();
      return c.json({
        collection:
          saved ?? (await settled(attempt.organizationId, attempt.id)),
      });
    },
  );

  /** Stop waiting. Nothing has been taken, so there is nothing to give back. */
  ctx.app.delete(
    "/api/pos/tickets/:id/collect",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);

      const attempt = await liveCollectionFor(
        organizationId,
        c.req.param("id"),
      );
      if (!attempt) return c.json({ collection: null });

      const provider = await providerFor(organizationId);
      await provider?.cancelReaderPayment?.(attempt.readerId);

      const [saved] = await db
        .update(collections)
        .set({ status: "cancelled", settledAt: new Date() })
        /*
         * Only while it is still waiting. A poll that heard "paid" while the
         * reader was being told to stop has the last word: the card was taken,
         * and overwriting that with "cancelled" hid the payment from the
         * tender, so the cashier asked the card for it again.
         */
        .where(
          and(
            eq(collections.id, attempt.id),
            eq(collections.status, "waiting"),
          ),
        )
        .returning();
      return c.json({
        collection:
          saved ?? (await settled(attempt.organizationId, attempt.id)),
      });
    },
  );
}

/** The attempt as another request left it, when this one lost the race. */
async function settled(organizationId: string, id: string) {
  const [row] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.organizationId, organizationId),
        eq(collections.id, id),
      ),
    )
    .limit(1);
  return row ?? null;
}
