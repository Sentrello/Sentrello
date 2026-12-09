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

/**
 * "12.50" → 1250. Anything unreadable is zero, never NaN.
 *
 * Read by `readMoney` below. It read a float, which keeps whatever comes
 * before the first character it does not like: "1,50" on an invoice line or
 * a journal was 1, and "1,234.56" was 1 too. Zero for what cannot be read is
 * a floor and not an answer, so a form asks `problem` first and does not
 * save while there is one.
 */
export function toCents(value: string): number {
  const read = readMoney(value, locale);
  return "cents" in read ? read.cents : 0;
}

/**
 * How this business writes numbers. Set from its country by `setFormats`, so
 * every reader below agrees with every figure the screens print.
 */
let locale = "en-US";
export function setNumberLocale(next: string) {
  locale = next;
}

/**
 * What a box holds, which decides how many decimals it may have.
 *
 * A percentage goes to four, because a rate is kept in millionths and
 * Quebec's is 9.975%; a quantity to three, thousandths; an exchange rate to
 * six. Each may be given fewer where the place it is stored has fewer.
 */
export const FIGURES: Record<
  "money" | "percent" | "quantity" | "rate" | "price" | "units" | "share",
  { decimals: number; noun: string; min?: number; max?: number }
> = {
  money: { decimals: 2, noun: "An amount" },
  percent: { decimals: 4, noun: "A percentage" },
  quantity: { decimals: 3, noun: "A quantity" },
  rate: { decimals: 6, noun: "A rate" },
  /*
   * The same three where nothing under nought means anything: a price, a
   * count of something, a share of a hundred. A box that took "-5" kept Save
   * open and left the refusal to the server, which gave it after the click
   * and, on five routes, in words about whole cents. `money`, `quantity` and
   * `percent` stay for the boxes where a minus is an answer: a deduction
   * line, units taken back, a statement that closes overdrawn.
   */
  price: { decimals: 2, noun: "An amount", min: 0 },
  units: { decimals: 3, noun: "A quantity", min: 0 },
  share: { decimals: 4, noun: "A percentage", min: 0, max: 100 },
};
export type Figure = keyof typeof FIGURES;
export type TypedFigure = { value: number } | { reason: string };

/**
 * A figure typed into a box, in this business's own notation: the whole
 * number it is once scaled by its decimals (12.5% at four is 125000), or the
 * reason it cannot be read. A percentage may end in a percent sign.
 */
export function read(
  typed: string,
  figure: Figure = "money",
  decimals: number = FIGURES[figure].decimals,
): TypedFigure {
  const { noun, min, max } = FIGURES[figure];
  const text =
    figure === "percent" || figure === "share"
      ? typed.trim().replace(/\s*%$/, "")
      : typed;
  const got = readScaled(text, locale, decimals, noun);
  if ("reason" in got) return got;
  // Said in the box, before the click, in words about the figure.
  if (min !== undefined && got.value < min * 10 ** decimals) {
    return {
      reason:
        min === 0
          ? `${noun} cannot be less than nought here.`
          : `${noun} is at least ${min} here.`,
    };
  }
  if (max !== undefined && got.value > max * 10 ** decimals) {
    return { reason: `${noun} is at most ${max} here.` };
  }
  return got;
}

/**
 * Why a box cannot be saved as it stands, or nothing. An empty box is no
 * problem here: whether it may be left empty is the form's own question.
 */
export function problem(
  typed: string,
  figure: Figure = "money",
  decimals?: number,
): string | undefined {
  if (!typed.trim()) return undefined;
  const got = read(typed, figure, decimals);
  return "reason" in got ? got.reason : undefined;
}

/**
 * A stored figure back in its box, written so `read` reads the same figure
 * out again: this business's decimal mark and no grouping. `String(1.234)`
 * in a box is one thousand two hundred and thirty-four in Berlin.
 */
export function shown(
  value: number,
  figure: Figure = "money",
  decimals: number = FIGURES[figure].decimals,
): string {
  return new Intl.NumberFormat(locale, {
    useGrouping: false,
    minimumFractionDigits: figure === "money" ? decimals : 0,
    maximumFractionDigits: decimals,
  }).format(value / 10 ** decimals);
}

/** The first problem among several money boxes, for a save button. */
export const anyProblem = (...typed: string[]): string | undefined =>
  typed.map((t) => problem(t)).find((p) => p !== undefined);

/**
 * An amount somebody typed, read strictly: cents, or the reason it is not one.
 *
 * Every reader here read a float, which stops at the first character it does
 * not like and keeps what came before. So "1,50" was one dollar, and a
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
  const got = readScaled(typed, locale, 2, "An amount");
  return "value" in got ? { cents: got.value } : got;
}

/** The reader itself: `places` decimals at most, scaled to a whole number. */
function readScaled(
  typed: string,
  locale: string,
  places: number,
  noun: string,
): TypedFigure {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
  const decimal = parts.find((p) => p.type === "decimal")?.value ?? ".";
  const group = parts.find((p) => p.type === "group")?.value ?? ",";
  // How this country writes twelve and a half, for the reason to show.
  const example = new Intl.NumberFormat(locale, {
    minimumFractionDigits: Math.min(places, 2),
  }).format(1234.5);
  const refuse = (why: string): TypedFigure => ({
    reason: `${why} Write it like ${example}.`,
  });

  let text = typed.trim();
  const negative = text.startsWith("-");
  if (negative) text = text.slice(1);
  // A country that groups with a space: 1 234,50. Only between figures.
  if (/\s/.test(group)) text = text.replace(/(?<=\d)\s(?=\d{3})/g, "");
  if (!text) return refuse("There is nothing here.");
  if (!/^[0-9.,]+$/.test(text)) {
    return refuse(`${noun} is figures only: no letters, signs or spaces.`);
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
    /*
     * A comma and exactly three figures, where the comma is the decimal mark.
     *
     * "1,500" in Quebec is one and a half to the letter, and fifteen hundred
     * to anybody who has read an English invoice, which in Quebec is
     * everybody. A box that holds thousandths takes it as written. A box that
     * holds cents cannot, and "at most two decimal places" answers a question
     * the person typing fifteen hundred did not ask, so this one says both
     * readings and how to write each.
     */
    const after = text.length - lastDecimal - 1;
    if (decimal === "," && count(decimal) === 1 && after === 3 && places < 3) {
      const thousands = Number(text.replace(",", ""));
      const grouped = new Intl.NumberFormat(locale).format(thousands);
      const half = new Intl.NumberFormat(locale, {
        minimumFractionDigits: places,
      }).format(1.5);
      return {
        reason: `"${typed.trim()}" could be read two ways. Write ${grouped} or ${thousands} for a figure in the thousands; a decimal has at most ${PLACES[places] ?? places} figures after the comma, like ${half}.`,
      };
    }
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
      return refuse(`${noun} has one decimal separator.`);
    }
    const at = text.lastIndexOf(point);
    whole = text.slice(0, at);
    cents = text.slice(at + 1);
    if (!cents) return refuse("There is nothing after the decimal separator.");
    if (cents.length > places) {
      return refuse(
        places === 0
          ? `${noun} is a whole number here.`
          : `${noun} has at most ${PLACES[places] ?? places} decimal places.`,
      );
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
    return refuse(`${noun} is figures only: no letters, signs or spaces.`);
  }

  const value =
    Number(whole || "0") * 10 ** places + Number(cents.padEnd(places, "0"));
  if (!Number.isSafeInteger(value)) return refuse("That is too large.");
  return { value: negative ? -value : value };
}

const PLACES: Record<number, string> = {
  1: "one",
  2: "two",
  3: "three",
  4: "four",
  6: "six",
};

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
