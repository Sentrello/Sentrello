/**
 * Money entry, shared by every form that takes an amount.
 *
 * The browser is where floats get in: a text box holds "12.50" and the ledger
 * holds 1250. Converting in one place, tested, keeps the rest of the UI from
 * inventing its own rounding.
 */

export interface Line {
  description: string;
  quantity: number;
  /** integer cents */
  unitPrice: number;
  /** millionths: 99,750 is 9.975%. Wins when both rate fields are set. */
  taxRatePpm?: number | null;
  /** @deprecated basis points, read as `bp × 100` */
  taxRateBp?: number | null;
}

/** "12.50" → 1250. Anything unparseable is zero, never NaN. */
export function toCents(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/**
 * An amount somebody typed, read strictly: cents, or the reason it is not one.
 *
 * `toCents` above reads with `parseFloat`, which stops at the first character
 * it does not like and keeps what came before. So "1,50" was one dollar, and a
 * credit note was raised for it; "1,234.56" was one dollar too, "1.999" was
 * two, "1e2" a hundred and "5 dollars" five. Each is a figure nobody typed,
 * posted to the books under a document number that cannot be taken back.
 *
 * This one refuses instead of guessing. Figures, at most one decimal
 * separator, at most two decimals. A thousands separator only where it
 * groups in threes. And a comma or a point read the way the business's own
 * country writes numbers, with the other one taken as a decimal only where it
 * cannot be anything else: "1,50" and "12,5" on American books are a decimal
 * comma, because no thousands group is one or two figures long, while "1,500"
 * is fifteen hundred there and one and a half in Berlin.
 *
 * No floats on the way: the whole part and the decimals are joined as
 * integers, so 19.99 is 1999 without passing through 1998.9999.
 */
export type TypedMoney = { cents: number } | { reason: string };

export function readMoney(typed: string, locale = "en-US"): TypedMoney {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
  const decimal = parts.find((p) => p.type === "decimal")?.value ?? ".";
  const group = parts.find((p) => p.type === "group")?.value ?? ",";
  // How this country writes twelve and a half, for the reason to show.
  const example = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
  }).format(1234.5);
  const refuse = (why: string): TypedMoney => ({
    reason: `${why} Write it like ${example}.`,
  });

  let text = typed.trim();
  const negative = text.startsWith("-");
  if (negative) text = text.slice(1);
  // A country that groups with a space: 1 234,50. Only between figures.
  if (/\s/.test(group)) text = text.replace(/(?<=\d)\s(?=\d{3})/g, "");
  if (!text) return refuse("There is no amount here.");
  if (!/^[0-9.,]+$/.test(text)) {
    return refuse("An amount is figures only: no letters, signs or spaces.");
  }

  // The other of the two marks: a thousands separator, or nothing at all.
  const other = decimal === "," ? "." : ",";
  const groups = other === group;
  const lastDecimal = text.lastIndexOf(decimal);
  const lastOther = text.lastIndexOf(other);
  const count = (mark: string) => text.split(mark).length - 1;

  let whole = text;
  let cents = "";
  let point = "";
  if (lastDecimal >= 0 && lastOther >= 0) {
    // Both marks: the later one is the decimal, whichever country wrote it.
    point = lastDecimal > lastOther ? decimal : other;
  } else if (lastDecimal >= 0) {
    point = decimal;
  } else if (lastOther >= 0 && count(other) === 1) {
    const after = text.length - lastOther - 1;
    // One or two figures after it is no thousands group, so it is a decimal.
    if (after < 3) point = other;
    else if (!groups) {
      return refuse(`"${typed.trim()}" could be read two ways.`);
    }
  }
  if (point) {
    if (count(point) > 1) {
      return refuse("An amount has one decimal separator.");
    }
    const at = text.lastIndexOf(point);
    whole = text.slice(0, at);
    cents = text.slice(at + 1);
    if (!cents) return refuse("There is nothing after the decimal separator.");
    if (cents.length > 2) {
      return refuse("An amount has at most two decimal places.");
    }
  }

  // What is left in the whole part is grouping, and has to group in threes.
  const mark = point === other ? decimal : other;
  if (whole.includes(mark)) {
    const escaped = mark === "." ? "\\." : mark;
    if (!new RegExp(`^[1-9]\\d{0,2}(${escaped}\\d{3})+$`).test(whole)) {
      return refuse(`"${typed.trim()}" could be read two ways.`);
    }
    whole = whole.split(mark).join("");
  }
  if (!/^\d*$/.test(whole) || (!whole && !cents)) {
    return refuse("An amount is figures only: no letters, signs or spaces.");
  }

  const value = Number(whole || "0") * 100 + Number(cents.padEnd(2, "0"));
  if (!Number.isSafeInteger(value)) return refuse("That is too large.");
  return { cents: negative ? -value : value };
}

/** 1250 → "12.50", for putting cents back into a number input. */
export function toAmountInput(cents: number): string {
  return cents ? String(cents / 100) : "";
}

/**
 * Invoice totals, matching the server's `lineTotals`.
 *
 * Tax is rounded per line rather than on the subtotal: that is what the server
 * does, and a UI that rounds differently shows a customer a total the invoice
 * will not agree with.
 */
export function totals(lines: Line[]): {
  subtotal: number;
  tax: number;
  total: number;
} {
  let subtotal = 0;
  let tax = 0;
  for (const l of lines) {
    // No rounding of the net: quantity and unit price are both integers, so
    // this is exactly what `lineTotals` on the server computes.
    const net = l.quantity * l.unitPrice;
    subtotal += net;
    const ratePpm = l.taxRatePpm ?? (l.taxRateBp ?? 0) * 100;
    tax += Math.round((net * ratePpm) / 1_000_000);
  }
  return { subtotal, tax, total: subtotal + tax };
}
