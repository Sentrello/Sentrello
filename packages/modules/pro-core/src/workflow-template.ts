import { calendarDay } from "@sentrello/module-sdk";
import { valueAt } from "./workflow-triggers";

/**
 * Putting the record into what an automation writes.
 *
 * "Thanks for your order, {{record.name}}" — the smallest thing that makes an
 * automation feel like it knows who it is talking to, and the difference
 * between a business using this and a business writing the email by hand.
 *
 * Deliberately not a template *language*. No loops, no conditionals, no
 * expressions: those are a programming language in a text box, which is a
 * feature to maintain for ever and a way to put a customer's data into a stack
 * trace on somebody's screen. A value, or nothing.
 */

/** What a step can read: the record that changed, and earlier steps' output. */
export interface RunContext {
  record: Record<string, unknown> | null;
  before?: Record<string, unknown> | null;
  /**
   * What kind of record it is — "deal", "contact" — so a step that files
   * something against the record knows which column its id belongs in.
   * Contexts saved before this existed may not carry it; a step treats its
   * absence as "unknown", never as "deal".
   */
  entity?: string;
  steps: Record<string, unknown>;
  /**
   * The questions this run has asked a person, by the approval step's name.
   *
   * State rather than a table: an approval is part of one run's life, read
   * and written only through the run, and the run's context is already the
   * durable place a step keeps what it knows across a pause.
   */
  approvals?: Record<
    string,
    {
      title: string;
      askedAt: string;
      expiresAt: string;
      decision?: "approved" | "rejected";
      decidedBy?: string;
      decidedAt?: string;
      /** True when nobody answered and the time ran out. */
      expired?: boolean;
    }
  >;
  /** Who the automation is acting as, for anything that signs its work. */
  actor?: { id: string; name?: string | null } | null;
}

/**
 * The record as an automation may read it: without the customer's portal
 * credential.
 *
 * `portalToken` is the whole of a customer's portal login, and the CRM's own
 * routes strip it from every row they answer with, so `crm` rights alone never
 * show one. An automation read the row whole, so `{{record.portalToken}}` put
 * a customer's invoices into a task title or an email written by somebody with
 * no invoicing rights, and the run log — read on `crm: read` — kept a copy of
 * it in every run. Taken off wherever a record enters a run, so neither a
 * placeholder, a condition, a call-out nor the log ever holds it.
 */
const CREDENTIALS = ["portalToken", "portalTokenHash"];

export function withoutCredentials<T>(row: T): T {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  if (!CREDENTIALS.some((field) => field in row)) return row;
  const copy = { ...row } as Record<string, unknown>;
  for (const field of CREDENTIALS) delete copy[field];
  return copy as T;
}

const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

/**
 * What a value looks like when a person reads it.
 *
 * A date as a date rather than an ISO string with a T in the middle, and
 * nothing at all for a missing value — "Dear undefined" is the classic failure
 * of every mail merge ever written, and it is worse than a blank.
 */
function readable(
  value: unknown,
  path = "",
  locale = "en-GB",
  currency?: unknown,
): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    return calendarDay(value, locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }
  /*
   * Money as money, not as a count of cents.
   *
   * `record` is the row, so a deal's amount is `amountCents` — and an email
   * saying "worth 250000" is a placeholder that resolved correctly and is
   * still wrong in front of a customer. Every money column in this product
   * ends in `Cents` and holds an integer, which makes the name enough to know
   * what the number is.
   *
   * Written the way the business writes figures, which the step looks up once
   * rather than per placeholder: "2,500.00" was right in London and wrong in
   * Berlin, where it reads as two and a half. Where the row says its own
   * currency, the symbol comes with it; otherwise grouped digits and two
   * decimals, and the step's own text says which currency.
   */
  if (typeof value === "number" && /Cents$/.test(path)) {
    // `Intl.NumberFormat` rather than `toLocaleString`, so the guard that
    // looks for dates formatted without a zone can tell this is not one.
    return new Intl.NumberFormat(locale, {
      ...(typeof currency === "string" && /^[A-Z]{3}$/.test(currency)
        ? { style: "currency", currency }
        : {}),
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value / 100);
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function fill(
  text: string,
  context: RunContext,
  /** How the business writes numbers and dates: `moneyLocale(country)`. */
  locale = "en-GB",
): string {
  const root = context as unknown as Record<string, unknown>;
  return text.replace(PLACEHOLDER, (_whole, path: string) => {
    // The row a money field sits in, for its currency.
    const parent = path.includes(".")
      ? valueAt(root, path.slice(0, path.lastIndexOf(".")))
      : undefined;
    return readable(
      valueAt(root, path),
      path,
      locale,
      parent && typeof parent === "object"
        ? (parent as Record<string, unknown>).currency
        : undefined,
    );
  });
}

/**
 * The same, through anything a step was configured with.
 *
 * A step's settings are a small object — a subject, a body, a field and a value
 * — and every string in it may carry a placeholder. Walking it once here means
 * no step has to remember to do it, and a step that forgot would be one that
 * emails somebody the literal text `{{record.name}}`.
 */
export function fillAll<T>(
  settings: T,
  context: RunContext,
  locale?: string,
): T {
  if (typeof settings === "string") {
    return fill(settings, context, locale) as unknown as T;
  }
  if (Array.isArray(settings)) {
    return settings.map((item) =>
      fillAll(item, context, locale),
    ) as unknown as T;
  }
  if (settings && typeof settings === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings)) {
      out[key] = fillAll(value, context, locale);
    }
    return out as T;
  }
  return settings;
}
