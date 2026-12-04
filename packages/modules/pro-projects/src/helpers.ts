import { RequestFieldError, asWholeNumber } from "@sentrello/db/request-values";
import { dayFrom } from "@sentrello/db/timezone";
import type { defineMiddleware } from "@sentrello/module-sdk";

/**
 * The per-request entitlement gate each register function is handed.
 *
 * Named through the SDK rather than as Hono's own type: the container links a
 * bundle against the SDK and not against Hono, so Hono's name for a
 * middleware is a name this package cannot use.
 */
export type ProOnly = ReturnType<typeof defineMiddleware>;

/**
 * The most a 32-bit column holds: 2,147,483,647, which in cents is a little
 * over twenty-one million.
 *
 * Every figure this module stores is one — rates, costs, budgets, minutes,
 * positions. A bigger one was not refused anywhere: it reached the insert, the
 * database said "integer out of range", and the caller was told the software
 * had broken. A rate typed with three zeros too many, or a year of materials
 * on a large job, is a mistake to name, not a crash.
 *
 * Known limit: the ceiling is the column's, not the business's. Widening the
 * money columns to 64 bits is a type change the additive-migration guard
 * refuses, so until that is decided a job over twenty-one million is refused
 * by name rather than recorded.
 */
export const MOST_A_COLUMN_HOLDS = 2_147_483_647;

/** `n`, or a refusal naming `field` when a column cannot hold it. */
export function fits(n: number, field: string): number {
  if (Math.abs(n) > MOST_A_COLUMN_HOLDS) {
    throw new RequestFieldError(
      field,
      `${field} comes to ${n}, and the most one record can hold is 2,147,483,647.`,
    );
  }
  return n;
}

/** A whole number from a request, refused by name if no column could keep it. */
export function asStoredWhole(
  value: unknown,
  field: string,
  fallback?: number,
): number {
  return fits(asWholeNumber(value, field, fallback), field);
}

/**
 * A day from a request, as a `date` column keeps it (`YYYY-MM-DD`), or nothing
 * (absent, null or ""), or a refusal naming the field.
 *
 * `body.startsOn as string` is a claim about what a caller sends, not a check:
 * "next week" reached Postgres and came back a 500, and `{}` or `5` reached a
 * working-day count that could not read either. A day that never existed —
 * the 30th of February — is refused here too, rather than rolled into March.
 */
export function asDayOrNothing(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  const day = dayFrom(value);
  if (!day) {
    throw new RequestFieldError(
      field,
      `${field} has to be a date written 2026-03-31, and what arrived was ${said(value)}.`,
    );
  }
  return day.toISOString().slice(0, 10);
}

/** What the caller sent, said in words rather than printed back at them. */
function said(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "an object";
  if (typeof value === "string") return `"${value.slice(0, 40)}"`;
  return `${value}`;
}

export { refuseUnwritable } from "@sentrello/db/request-values";
