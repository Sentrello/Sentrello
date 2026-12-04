import { poolSize } from "@sentrello/db";
import type { defineMiddleware } from "@sentrello/module-sdk";

/**
 * The per-request entitlement gate each register function is handed.
 *
 * Named through the SDK rather than as Hono's own type: the container links a
 * bundle against the SDK and not against Hono, so Hono's name for a
 * middleware is a name this package cannot use.
 */
export type ModuleOnly = ReturnType<typeof defineMiddleware>;

/**
 * A 64-bit total from Postgres, read back as a number, or refused.
 *
 * **Every `sum()` over money is computed and returned as `bigint`.** Money is
 * integer cents, so a 32-bit total runs out at 2,147,483,647 — $21,474,836.47
 * of *lifetime* trading — and past that the query does not get slower, it
 * fails: `integer out of range`, a hard 500, on a screen that worked
 * yesterday and will never work again. It is a business punished for doing
 * well. A sum of units has the same ceiling in a different unit.
 *
 * The driver hands a bigint back as a **string**, and that is right: above
 * 2^53 it cannot be a JavaScript number without silently rounding, and a
 * total that quietly becomes a float is the same bug in better clothes. So
 * the conversion is deliberate and refuses what it cannot represent rather
 * than returning a figure that is wrong. 2^53 cents is ninety trillion
 * dollars; a business that reaches it has a different problem.
 *
 * Written out in each module rather than shared: the container links a bundle
 * against the platform's packages only, so a module cannot import from
 * another module.
 */
export function asTotal(value: unknown): number {
  const total = Number(value ?? 0);
  if (!Number.isSafeInteger(total)) {
    throw new Error(`a total too large to report exactly: ${String(value)}`);
  }
  return total;
}

/**
 * A seat for work that holds a lock on one connection and writes on others.
 *
 * `placeOrder` and `applyPaymentEvent` each open a transaction only to hold an
 * advisory lock, and do their reading and writing on other connections from
 * the same pool. That is one connection held plus two or three borrowed. Ten
 * of them at once — ten shoppers, or one processor delivering ten events —
 * took all ten of the pool's connections holding locks, and every holder then
 * waited for a connection none of them would hand back. Nothing errored; the
 * whole instance answered nothing for a minute, until Postgres killed the
 * idle transactions. Found 10 October 2026 by placing ten orders at once.
 *
 * So the holders take a seat first, and the seats are a quarter of the pool:
 * four connections each at most, and what is left over is always enough for
 * every seated holder to finish. Waiting for a seat holds no connection.
 *
 * Never nested. A holder that asks for a second seat can wait for itself.
 */
const SEATS = Math.max(1, Math.floor(poolSize() / 4));
let occupied = 0;
const waiting: (() => void)[] = [];

export async function withSeat<T>(work: () => Promise<T>): Promise<T> {
  if (occupied < SEATS) occupied += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    // Handed straight to the next in line, so a seat is never free and taken
    // twice in the same tick.
    const next = waiting.shift();
    if (next) next();
    else occupied -= 1;
  }
}

export { refuseUnwritable } from "@sentrello/db/request-values";
