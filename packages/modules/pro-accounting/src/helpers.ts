import { and, db, eq, inArray, schema } from "@sentrello/db";
import { dayIn, dayOf } from "@sentrello/db/day";
import { RequestFieldError } from "@sentrello/db/request-values";
import {
  type Interval,
  anchorFrom,
  nextRun,
} from "@sentrello/db/subscriptions";
import { dayFrom, timezoneFor } from "@sentrello/db/timezone";
import type { defineMiddleware } from "@sentrello/module-sdk";

/**
 * Two of the Free half's small predicates, carried here rather than imported.
 *
 * The container links a bundle against exactly five core packages — the SDK,
 * auth, db, the licensing client and email — and the accounting package is
 * not one of them, so its exports are out of reach at runtime here. The
 * helpers with an invariant attached — the ownership check, the amount
 * reader, the ledger readers, the VAT return — live in `@sentrello/db` now
 * and are imported from there. What is left is two four-line pure predicates
 * with nothing to drift: a shared export for them would cost more than the
 * copy.
 */

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

/** Where a column is, whatever this bank chose to call it. */
export function columnIndex(header: string[], ...candidates: string[]): number {
  // "Amount (GBP)" is the amount: a currency in brackets is a label.
  const normalized = header.map((cell) =>
    cell
      .trim()
      .toLowerCase()
      .replace(/\s*\([^)]*\)\s*$/, ""),
  );
  for (const candidate of candidates) {
    const found = normalized.indexOf(candidate);
    if (found !== -1) return found;
  }
  return -1;
}

/**
 * Whether a typed date names a day rather than a moment.
 *
 * A bare `2026-09-29` is read as midnight UTC, which is the evening of the
 * 28th in New York — so posted as an instant it fell on the wrong side of a
 * closed period. Its answer goes to `postJournalEntry` as `day`. A value with
 * a time on it meant that time and stays an instant.
 */
export function namesADay(value: unknown): boolean {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

/**
 * The per-request entitlement gate each register function is handed.
 *
 * Named through the SDK rather than as Hono's own type: the container links a
 * bundle against the SDK and not against Hono, so Hono's name for a
 * middleware is a name this package cannot use.
 */
export type ProOnly = ReturnType<typeof defineMiddleware>;

/**
 * Where a paused schedule picks up again: its first run on or after today,
 * in the business's own zone.
 *
 * Pausing stops the run and leaves the schedule where it was, so a monthly
 * schedule paused in March and resumed in July still said March, and the
 * nightly run then raised March, April, May and June, one a night, for months
 * the business had stopped it for. Returned unchanged when it is not behind.
 *
 * Every step keeps the schedule's own day (`anchorDay`), or the paused date's
 * where it has none, so a schedule on the 31st paused over February comes back
 * on a 31st where the month has one.
 */
export async function resumedFrom(
  organizationId: string,
  next: Date,
  interval: string,
  every: number,
  anchorDay?: number | null,
): Promise<Date> {
  const today = dayIn(new Date(), await timezoneFor(organizationId));
  const anchor = anchorFrom(anchorDay) ?? next;
  let at = next;
  while (dayOf(at) < today) {
    at = nextRun(at, interval as Interval, every, anchor);
  }
  return at;
}

/**
 * The most a money column holds: 2,147,483,647 cents, a little over twenty-one
 * million.
 *
 * Every amount this bundle writes lands in a 32-bit column — the journal's own
 * lines included — and nothing refused a bigger one. A thirty-million building,
 * a year's budget for a large revenue line, a transfer between two treasury
 * accounts: each reached the insert, the database said "integer out of range",
 * and the person typing was told the software had broken.
 *
 * Known limit: the ceiling is the columns', which live in the Free half's
 * schema. Until they are widened to 64 bits, a figure past it is refused by
 * name rather than recorded. The same check is in the projects bundle; the
 * shared request readers are where both belong.
 */
export const MOST_A_COLUMN_HOLDS = 2_147_483_647;

/** `cents`, or a 400 naming `field` when no column could keep it. */
export function fits(cents: number, field: string): number {
  if (Math.abs(cents) > MOST_A_COLUMN_HOLDS) {
    throw new RequestFieldError(
      field,
      `${field} comes to ${cents}, and the most one record can hold is 2,147,483,647.`,
    );
  }
  return cents;
}

/**
 * Why an account was refused a posting, where the reason is that it is
 * archived: the account by name, and what to do about it.
 *
 * `ownedAccount` answers yes or no, and its no covers both an id that is not
 * this business's and one it archived. Only the second is a person's to fix,
 * and "not one of yours" about their own Office Rent sends them looking for a
 * typo. Null when none of `accountIds` is an archived account of this
 * business's, so the caller's own refusal stands.
 */
export async function archivedRefusal(
  organizationId: string,
  accountIds: readonly (string | null | undefined)[],
): Promise<string | null> {
  const ids = accountIds.filter((id): id is string => !!id && isUuid(id));
  if (ids.length === 0) return null;
  const rows = await db
    .select({
      name: schema.accounts.name,
      archivedAt: schema.accounts.archivedAt,
    })
    .from(schema.accounts)
    .where(
      and(
        inArray(schema.accounts.id, ids),
        eq(schema.accounts.organizationId, organizationId),
      ),
    );
  const archived = rows.find((row) => row.archivedAt);
  return archived
    ? `${archived.name} is archived. Restore it in the chart of accounts, or choose another account.`
    : null;
}

/**
 * A day from a request — midnight UTC, the way every day column here keeps
 * one — or nothing (absent, null or ""), or a refusal naming the field.
 *
 * `dayFrom` answers null for anything it cannot read, and a route that took
 * that null as "no date" stored a schedule with no end, a bill with no due
 * date or an asset sold on no day at all, for "next month" or `{}`, and said
 * 201. A day that never existed — the 30th of February — is refused too.
 */
export function asDayOrNothing(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const day = dayFrom(value);
  if (!day) {
    throw new RequestFieldError(
      field,
      `${field} has to be a date written 2026-03-31, and what arrived was ${said(value)}.`,
    );
  }
  return day;
}

/** What the caller sent, said in words rather than printed back at them. */
function said(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "an object";
  if (typeof value === "string") return `"${value.slice(0, 40)}"`;
  return `${value}`;
}

export { refuseUnwritable } from "@sentrello/db/request-values";
