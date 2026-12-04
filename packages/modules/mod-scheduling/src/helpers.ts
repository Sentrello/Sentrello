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
 * Whether a string names a timezone this runtime knows.
 *
 * Here rather than in `index.ts`, where it lived privately, because the
 * schedules routes need the same answer: a schedule carries its own zone,
 * and an unknown one is not a wrong label but a broken booking page —
 * `Intl.DateTimeFormat` throws on it, and every slot the engine works out
 * goes through one.
 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export { refuseUnwritable } from "@sentrello/db/request-values";
