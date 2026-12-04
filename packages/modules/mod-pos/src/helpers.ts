import { and, db, eq, inArray, isNull, lt, or } from "@sentrello/db";
import type { defineMiddleware } from "@sentrello/module-sdk";
import { tickets } from "./schema";

/**
 * The per-request entitlement gate each register function is handed.
 *
 * Named through the SDK rather than as Hono's own type: the container links a
 * bundle against the SDK and not against Hono, so Hono's name for a
 * middleware is a name this package cannot use.
 */
export type ModuleOnly = ReturnType<typeof defineMiddleware>;

/**
 * One change to a ticket at a time.
 *
 * Every till route reads the ticket, decides, and then writes in several
 * separately-committing steps — place the order, take the payment, put cash
 * in the drawer, close the ticket. Two presses of the same button both read
 * the ticket open and both went all the way through: ten presses of pay on
 * one share of a split bill put the cash in the drawer ten times, and ten
 * presses of join moved the same lines across ten times. Found 10 October
 * 2026 by pressing each ten times at once.
 *
 * A claim on the row, not a lock. The ticket is marked busy by a conditional
 * update that only one request can win, and the winner clears it when it is
 * done; everybody else is told straight away that another till has it. No
 * connection is held while the work runs — a database lock has to sit on one
 * while the work borrows others from the same pool, and ten of those at once
 * is how the Shop's own locks froze the instance — and the claim is in the
 * database, so it holds however many processes serve the tills.
 *
 * A time rather than a flag, so a request that dies halfway leaves a ticket
 * that frees itself after `HOLD_MS` instead of one stuck for ever; and the
 * release names the time it wrote, so a request that outlived its claim never
 * clears somebody else's.
 *
 * Several tickets are claimed in sorted order and given back if any one is
 * taken, so joining A into B while B joins into A refuses one of them rather
 * than deadlocking. Never nested on the same ticket.
 */
const HOLD_MS = 120_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const BUSY =
  "another till is changing that ticket right now — try again in a moment";

async function letGo(organizationId: string, ids: string[], until: Date) {
  if (ids.length === 0) return;
  await db
    .update(tickets)
    .set({ claimExpiresAt: null })
    .where(
      and(
        eq(tickets.organizationId, organizationId),
        inArray(tickets.id, ids),
        eq(tickets.claimExpiresAt, until),
      ),
    );
}

export async function oneAtATime<T>(
  organizationId: string,
  ticketIds: string[],
  work: () => Promise<T>,
): Promise<T | Response> {
  // Anything that is not an id finds no ticket inside, and is answered there.
  const ids = [...new Set(ticketIds.filter((id) => UUID.test(id)))].sort();
  const until = new Date(Date.now() + HOLD_MS);
  const held: string[] = [];
  for (const id of ids) {
    const [claimed] = await db
      .update(tickets)
      .set({ claimExpiresAt: until })
      .where(
        and(
          eq(tickets.organizationId, organizationId),
          eq(tickets.id, id),
          or(
            isNull(tickets.claimExpiresAt),
            lt(tickets.claimExpiresAt, new Date()),
          ),
        ),
      )
      .returning({ id: tickets.id });
    if (claimed) {
      held.push(id);
      continue;
    }
    const [exists] = await db
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(eq(tickets.organizationId, organizationId), eq(tickets.id, id)),
      )
      .limit(1);
    // No such ticket is the route's own 404, not a busy one.
    if (!exists) continue;
    await letGo(organizationId, held, until);
    return Response.json({ error: BUSY, busy: true }, { status: 409 });
  }
  try {
    return await work();
  } finally {
    await letGo(organizationId, held, until);
  }
}
