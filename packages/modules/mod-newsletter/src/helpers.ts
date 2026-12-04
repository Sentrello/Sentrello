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

export { refuseUnwritable } from "@sentrello/db/request-values";
