import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq } from "@sentrello/db";
import { asWholeNumber, noughtOrMore } from "@sentrello/db/request-values";
import type { ModuleContext } from "@sentrello/module-sdk";
import { posSettingsFor, reliefFor } from "./adjustments";
import { oneAtATime } from "./helpers";
import { type BillPart, billParts, tickets } from "./schema";
import { shop } from "./shop-api";

/**
 * Splitting a bill.
 *
 * **One sale, several payments.** The goods left the kitchen once and the
 * stock moved once, so the books post one sale; what there are several of is
 * people paying. Carving the ticket into child orders would deduct stock once
 * per share and show the ledger ten sales of a tenth each — wrong in a way
 * that surfaces at stocktake rather than at the counter.
 *
 * **The allocation is the hard part.** Cents do not divide: ten ways on
 * £127.30 is £12.73 each and nothing left over, but nine ways is not. The
 * Shop's `apportion` floors every share and hands the leftover pennies to the
 * largest weights, so the shares sum back to the bill by construction.
 *
 * It is deliberately NOT `spread`, which sits beside it and caps at the sum of
 * its weights because what it apportions is a discount. This file called that
 * one first, and three people would have been charged a penny each.
 *
 * **Written down rather than recomputed.** A reprint months later has to
 * reproduce the split that was actually charged, not work one out again from
 * a ticket that may since have been discounted.
 */

/** What the whole bill comes to right now, before anybody pays anything. */
async function billTotal(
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

/** The parts of a ticket, in the order a screen shows them. */
export async function partsOf(
  organizationId: string,
  ticketId: string,
): Promise<BillPart[]> {
  return db
    .select()
    .from(billParts)
    .where(
      and(
        eq(billParts.organizationId, organizationId),
        eq(billParts.ticketId, ticketId),
      ),
    )
    .orderBy(asc(billParts.position));
}

export function registerSplit(ctx: ModuleContext): void {
  ctx.app.get(
    "/api/pos/tickets/:id/parts",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c) => {
      const organizationId = activeOrganizationId(c.get("session"));
      if (!organizationId) return c.json({ error: "no organization" }, 400);
      return c.json({
        parts: await partsOf(organizationId, c.req.param("id")),
      });
    },
  );

  /**
   * Carve the bill up.
   *
   * Two ways, because both happen at a counter: evenly, which is the table
   * that says "just split it", and by weight, which is "I had the steak" with
   * each share's own subtotal as its weight. One route, because the only
   * difference is where the weights come from — and a second route would be a
   * second place the allocation could be got wrong.
   *
   * `pos:sell`: splitting a bill is the counter's job, not a manager's.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/split",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    (c) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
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

          const settings = await posSettingsFor(organizationId);
          if (!settings.splitAllowed) {
            return c.json({ error: "this business does not split bills" }, 409);
          }

          const body = (await c.req.json().catch(() => ({}))) as {
            ways?: number;
            weights?: number[];
            labels?: string[];
          };

          /*
           * Weights, however they were asked for.
           *
           * `ways: 4` is four equal weights; a list of weights is "I had the
           * steak". Both end up in the same allocation, which is the only place
           * the arithmetic lives.
           */
          const weights =
            Array.isArray(body.weights) && body.weights.length > 0
              ? // Whole and nought or more, or refused by name: a weight of
                // -3 was a share of nothing and 2.5 a share of 2, both a 200.
                body.weights.map((w, i) =>
                  noughtOrMore(
                    asWholeNumber(w, `weights[${i}]`),
                    `weights[${i}]`,
                  ),
                )
              : Array.from(
                  {
                    length: noughtOrMore(
                      asWholeNumber(body.ways, "ways", 0),
                      "ways",
                    ),
                  },
                  () => 1,
                );

          if (weights.length < 2) {
            return c.json({ error: "a split is two ways or more" }, 400);
          }
          if (
            settings.splitMaxWays !== null &&
            weights.length > settings.splitMaxWays
          ) {
            return c.json(
              {
                error: `this business splits a bill ${settings.splitMaxWays} ways at most`,
              },
              409,
            );
          }
          if (weights.every((w) => w === 0)) {
            return c.json({ error: "every share would be nothing" }, 400);
          }

          /*
           * Already split, and something is already paid.
           *
           * Re-splitting after money has been taken would move a figure somebody
           * has already settled against, so it is refused rather than reconciled.
           * Before anything is paid, re-splitting is just changing your mind and
           * is allowed.
           */
          const already = await partsOf(organizationId, ticket.id);
          if (already.some((part) => part.status === "settled")) {
            return c.json(
              {
                error:
                  "part of this bill is already paid — it cannot be re-split",
              },
              409,
            );
          }

          const total = await billTotal(organizationId, ticket);
          if (total === null)
            return c.json({ error: "there is nothing on this sale" }, 409);
          if (total <= 0)
            return c.json({ error: "there is nothing left to pay" }, 409);

          // The Shop's own allocator, which already apportions tax on a partial
          // refund. Cent-exact, and it sums back to the total by construction.
          /*
           * `apportion`, not `spread`.
           *
           * They sit next to each other in the Shop and do different jobs.
           * `spread` caps at the sum of its weights, because it apportions a
           * discount and a discount cannot exceed the lines it comes off — given a
           * bill of 1273 and three equal weights it returns one penny each. This
           * one treats the weights as ratios and hands out the whole bill. The
           * first version of this file called the wrong one and the tests caught
           * it on the first run.
           */
          const shares = shop().apportion(total, weights);

          const made = await db.transaction(async (tx) => {
            await tx.delete(billParts).where(eq(billParts.ticketId, ticket.id));
            return tx
              .insert(billParts)
              .values(
                shares.map((amountCents, i) => ({
                  organizationId,
                  ticketId: ticket.id,
                  position: i + 1,
                  label: body.labels?.[i]?.trim() || null,
                  amountCents,
                })),
              )
              .returning();
          });

          return c.json({
            parts: made.sort((a, b) => a.position - b.position),
          });
        },
      ),
  );

  /** Put it back together, while nobody has paid. */
  ctx.app.delete(
    "/api/pos/tickets/:id/split",
    requireSession(),
    requirePermission({ pos: ["sell"] }),
    (c) =>
      oneAtATime(
        activeOrganizationId(c.get("session")),
        [c.req.param("id") ?? ""],
        async () => {
          const organizationId = activeOrganizationId(c.get("session"));
          if (!organizationId) return c.json({ error: "no organization" }, 400);
          const ticketId = c.req.param("id");

          const parts = await partsOf(organizationId, ticketId);
          if (parts.some((part) => part.status === "settled")) {
            return c.json(
              {
                error:
                  "part of this bill is already paid — it cannot be joined up",
              },
              409,
            );
          }
          await db.delete(billParts).where(eq(billParts.ticketId, ticketId));
          return c.json({ parts: [] });
        },
      ),
  );
}
