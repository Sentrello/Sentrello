import { db, sql } from "@sentrello/db";
import { PeriodClosedError } from "@sentrello/db/ledger";
import { MoneyError } from "@sentrello/db/money";
import { RequestFieldError } from "@sentrello/db/request-values";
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
 * A nightly run, one at a time; null when another is already under way.
 *
 * Every invoice a run raises is claimed by a unique row, so two runs cannot
 * bill one period twice. What they could do was freeze the instance: each
 * waits on the other's uncommitted claim while holding a pool connection, and
 * the run that holds the claim needs one more to finish — ten at once and
 * nobody ever did. The `try` form refuses a second run instead of parking it
 * (see `holdCreditBalance` in Core), and a refused run has nothing to do,
 * because the one that holds the lock is doing it.
 */
export async function oneRunAtATime<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [lock] = (await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtext(${key})) as held`,
    )) as unknown as { held: boolean }[];
    return lock?.held ? run() : null;
  });
}

/**
 * One subscription's problem, not the whole run's.
 *
 * A currency nobody has priced and a month closed under the run were always
 * skipped and named. A figure too large to keep was not: a period that came to
 * more than a 32-bit column holds — two thousand seats of a $10,000 plan —
 * failed as "integer out of range" or as the ledger's refusal of it, and
 * either one ended the night's run, so every subscription due after it went
 * unbilled with it. Skipped now, with the reason, like the other two.
 */
export function isOneSubscriptionsProblem(err: unknown): err is Error {
  if (
    err instanceof MoneyError ||
    err instanceof PeriodClosedError ||
    err instanceof RequestFieldError
  ) {
    return true;
  }
  // Postgres's own "integer out of range", however the driver wrapped it.
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  return (
    (err as { code?: unknown } | null)?.code === "22003" ||
    cause?.code === "22003"
  );
}

export { refuseUnwritable } from "@sentrello/db/request-values";
