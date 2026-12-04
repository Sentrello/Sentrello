import { and, db, eq } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import { operations, printJobs } from "./schema";

/**
 * Do this once, however many times it is asked for.
 *
 * A till that loses its network keeps selling and queues what it did. When the
 * network comes back the queue is sent, and a queue can be sent twice: a retry,
 * a reconnect halfway through, an operator pressing send again because nothing
 * appeared to happen. **A till that charges twice for one coffee is worse than
 * a till that stops**, so every change a terminal makes carries a name it chose
 * itself, and a name already seen is answered rather than repeated.
 *
 * The stored answer is returned verbatim. Recomputing it would be nearly right
 * and occasionally not — a second reply with a different order number, or a
 * different figure for change, leaves the person at the counter holding two
 * answers and no way to tell which one the customer was given.
 *
 * **Named by the terminal, not by us.** A server-generated id cannot help: the
 * terminal has to know the name *before* it sends, or a reply lost on the way
 * back is indistinguishable from a request that never arrived.
 *
 * Without an id this does nothing but run the work — an online till pressing
 * buttons in front of a person is not at risk of replaying anything, and
 * demanding ceremony from it would be ceremony for its own sake.
 */
/**
 * A stable fingerprint of what was asked for.
 *
 * Keys sorted, because `JSON.stringify` preserves insertion order and two
 * terminals building the same body in a different order would otherwise
 * disagree about whether they asked the same thing. Nested objects too: the
 * card slip and the modifier list are both objects inside the body.
 *
 * Not a hash of the whole request — the operation id itself is in there, and
 * so is whatever a future field adds. It is the body as the handler read it,
 * which is exactly the thing that must not differ between two uses of one name.
 */
export function fingerprint(body: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => key !== "operationId")
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, inner]) => [key, stable(inner)]),
      );
    }
    return value;
  };
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(JSON.stringify(stable(body) ?? null));
  return hasher.digest("hex");
}

/**
 * What a reused name looks like to a caller.
 *
 * Returned rather than thrown, and the reason is this file's own principle:
 * the money path is the one place not to be clever. A throw would surface as
 * a 500 through the host's error handler — a till would read it as "the server
 * is broken", queue the request, and send it again for ever. This shape is the
 * one every caller here already understands, so the refusal reaches the counter
 * as a sentence somebody can act on.
 */
export interface Reused {
  failed: string;
  status: 409;
}

export async function once<T extends Record<string, unknown>>(
  orgId: string,
  operationId: string | undefined,
  kind: string,
  ticketId: string | null,
  work: () => Promise<T>,
  /**
   * The request this name is for, so a reuse is caught rather than replayed.
   *
   * Optional, and that is deliberate: a caller that does not pass one keeps the
   * old behaviour exactly. Making it required would have meant changing three
   * handlers in the money path in the same commit as the mechanism, and the
   * whole point of this file is that the money path is the thing not to be
   * clever in.
   */
  request?: unknown,
): Promise<{ result: T | Reused; replayed: boolean }> {
  if (!operationId) return { result: await work(), replayed: false };

  const hash = request === undefined ? null : fingerprint(request);

  const [seen] = await db
    .select()
    .from(operations)
    .where(
      and(eq(operations.organizationId, orgId), eq(operations.id, operationId)),
    )
    .limit(1);
  if (seen) {
    /*
     * The same name for a different thing is a mistake, not a retry.
     *
     * Only where both sides have a fingerprint. A row written before this
     * existed has none, and refusing a replay of one of those would turn an
     * old queue draining into a wall of errors over a check that cannot
     * actually tell whether anything differs.
     */
    if (hash && seen.requestHash && seen.requestHash !== hash) {
      return {
        result: {
          failed:
            "that name was already used for something else on this till — " +
            "the sale was not rung. Try it again.",
          status: 409,
        },
        replayed: true,
      };
    }
    return { result: (seen.result ?? {}) as T, replayed: true };
  }

  const result = await work();

  /*
   * Written after the work, and a collision here is a race rather than a
   * mistake: two copies of the same operation arriving at once, which is
   * exactly what a flaky connection produces. The second insert does nothing
   * and both callers get an answer.
   *
   * The window between doing the work and recording it is real and is the
   * reason this is not a lock: a lock held across a payment is a till that
   * freezes mid-queue, and the cost of the race — one duplicate in the moment
   * two identical requests overlap — is smaller than the cost of the cure.
   */
  await db
    .insert(operations)
    .values({
      id: operationId,
      organizationId: orgId,
      kind,
      ticketId,
      result,
      requestHash: hash,
    })
    .onConflictDoNothing();

  return { result, replayed: false };
}

/**
 * How long a name is remembered: thirty days.
 *
 * This table is the only thing in the till that grows without a bound — a row
 * per line and a row per tender, for ever, on a box under a counter. Nothing
 * else here is: a ticket, a drawer, a Z closure and a receipt are each evidence
 * of money taken, and none of them may ever be swept by anything.
 *
 * Thirty days is a month of the worst connection anybody has. The window that
 * actually matters is minutes — a till reconnects and sends its queue — and the
 * rest is margin for a terminal left in a drawer over a closed season and
 * switched on again. Past that, the queue it is holding is a queue of prices
 * and tax rates that have since changed, and replaying it would be worse than
 * refusing it.
 *
 * **Removed, never emptied.** The stored answer *is* the row: an operation
 * whose result has been taken out would replay as an empty reply, which is the
 * one failure this whole mechanism exists to prevent. So it has one horizon.
 *
 * `at` is never null — an operation is recorded once its work is done — so
 * every row is eligible once it is old enough.
 */
export const OPERATION_LOG: RetentionPolicy<typeof operations> = {
  id: "pos-operations",
  label: "Till operation log",
  table: operations,
  clock: operations.at,
  window: () => ({ removeAfterDays: 30 }),
};

/**
 * The print queue, which is a queue and not a record.
 *
 * What was printed is on the receipt — numbered, frozen, with every reprint
 * counted — so these rows answer "is anything waiting" and nothing else. A
 * fortnight is long enough that a printer switched off over a holiday still
 * prints what it missed, and short enough that a counter's queue is not a year
 * of paper nobody read.
 *
 * `createdAt` rather than `finishedAt`: a job that failed three times never
 * finishes, and the one row that most needs sweeping is the one that never got
 * printed.
 */
export const PRINT_QUEUE: RetentionPolicy<typeof printJobs> = {
  id: "pos-print-jobs",
  label: "Printer queue",
  table: printJobs,
  clock: printJobs.createdAt,
  window: () => ({ removeAfterDays: 14 }),
};

export function registerPosRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(OPERATION_LOG);
  ctx.registerRetention?.(PRINT_QUEUE);
}
