import { quantityText } from "@sentrello/db/money";
import { moneyLocale, typingLocale } from "@sentrello/module-sdk/money-locale";
/**
 * The small set of primitives every screen is built from.
 *
 * Hand-written rather than pulled from a component library: the whole product
 * is tables, forms and money, and each of these is a few lines. Every one reads
 * the design tokens in index.css, so light and dark come free and the app can
 * be rethemed from one file.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { may } from "./api";
import {
  countriesByName,
  countryName,
  ELSEWHERE,
  SERVED,
} from "./country-data";
import { Icon } from "./icons";
import {
  type Figure,
  problem,
  readMoney,
  setNumberLocale,
  type TypedMoney,
} from "./money";
import { unreachableMessage } from "./unreachable";

export const border = { borderColor: "var(--border)" };
export const muted = { color: "var(--text-muted)" };

/**
 * Black or white on a colour somebody else chose.
 *
 * A tag's colour is the business's, not ours, so no fixed text colour is right
 * for all of them: `#1a1a1a` on the purple in the palette measures 4.39:1 —
 * under the line — while white on it is comfortable. Picking by luminance is
 * the only version that holds for a colour we have not seen.
 *
 * Relative luminance per WCAG, not a brightness eyeball: the two differ most
 * exactly in the middle of the range, which is where the palette lives.
 */
export function textOn(background: string): string {
  const hex = background.trim().replace("#", "");
  const full =
    hex.length === 3
      ? hex
          .split("")
          .map((c) => c + c)
          .join("")
      : hex;
  if (full.length !== 6) return "#1a1a1a";

  const channel = (pair: string): number => {
    const v = Number.parseInt(pair, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * channel(full.slice(0, 2)) +
    0.7152 * channel(full.slice(2, 4)) +
    0.0722 * channel(full.slice(4, 6));

  /*
   * Pure black, not the near-black used elsewhere.
   *
   * `#1a1a1a` is the body colour and looks the same to the eye, and on the
   * palette's purple it measures **4.31:1** against black's 5.31 — the wrong
   * side of the line for the sake of a shade nobody can see. This is the one
   * place where the darker value is worth having.
   */
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)
    ? "#000000"
    : "#ffffff";
}
/** A raised surface. Exported for `AuthShell`, which is a card before the kit's `Card` exists in the tree. */
export const raised = {
  background: "var(--surface-raised)",
  ...border,
};

/**
 * How this person wants dates and money written.
 *
 * A module-level value set once when the profile loads, rather than a context
 * threaded through every screen: `formatMoney` and `formatDate` are called
 * from dozens of places, most of them deep inside tables, and passing a
 * preference to each one would touch every file to change a comma.
 */
let formats = {
  /**
   * What this *person* asked to read money in, which is usually nothing.
   *
   * Empty means "whatever the business keeps its books in", below. It defaulted
   * to USD, so every figure the shell drew without a currency of its own — a
   * dashboard, a report, a summary card, around a hundred of them — was in
   * dollars on a British or Canadian instance until each person went to their
   * profile and typed three letters. Correctly punctuated dollars, which is the
   * part that made it look deliberate.
   */
  currency: "",
  dateFormat: "MDY",
  timezone: "",
  /**
   * The business's own country, which is the whole of how it writes a number.
   *
   * `en-US` for everybody wrote a European figure the American way — Germany
   * reads `1.279,97 €`, France `1 279,97 €` — and showed a Canadian business
   * `CA$1,279.97`, the form you use when you are *not* in Canada. The country
   * is enough on its own — `moneyLocale` turns it into the locale that
   * market's own documents are written in.
   *
   * Empty until the business says, and empty means what everything did
   * before the field was read.
   */
  countryCode: "",
  /**
   * Its state or province, as a code: "QC". Read for one thing, how a number
   * is typed, because Quebec writes 1 234,56 in a country that writes
   * 1,234.56.
   */
  region: "",
  /**
   * And what the business's books are actually kept in.
   *
   * From `/api/_meta`, beside the country, because it is the same kind of fact:
   * one per instance, the same for everybody signed into it. A document with a
   * currency of its own still passes it in — an invoice raised in euros is in
   * euros whoever is reading it.
   */
  businessCurrency: "",
  /**
   * Where the business keeps its days, from `/api/_meta`. Empty is UTC, as it
   * is on the server — never the reader's own clock.
   */
  businessTimezone: "",
};

/**
 * Today where the business is, as a date input wants it: `2026-10-09`.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC day — tomorrow from five
 * in the evening in New York, yesterday until ten in the morning in Sydney —
 * and a form that opens on it books an hour, a bill or a due date to a day
 * the business was not having. `days` and `months` move it for a default like
 * "thirty days out" or "a year back", on the calendar rather than the clock.
 */
export function businessToday(
  shift: { days?: number; months?: number } = {},
): string {
  return shiftDay(zoneDay(new Date()), shift);
}

/** The day `when` falls on where the business is, `2026-10-09`. */
function zoneDay(when: Date): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(when);
  try {
    return format(formats.businessTimezone || "UTC");
  } catch {
    // A zone the runtime cannot resolve: UTC, as the server does.
    return format("UTC");
  }
}

/** `day` moved on the calendar, not the clock. */
function shiftDay(
  day: string,
  shift: { days?: number; months?: number } = {},
): string {
  if (!shift.days && !shift.months) return day;
  const d = new Date(`${day}T00:00:00Z`);
  if (shift.months) {
    // A month back from 31 March is the end of February, not the 3rd of March.
    const date = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + shift.months);
    if (d.getUTCDate() !== date) d.setUTCDate(0);
  }
  if (shift.days) d.setUTCDate(d.getUTCDate() + shift.days);
  return d.toISOString().slice(0, 10);
}

/**
 * The business's day a stored value belongs to, `2026-10-09`.
 *
 * Two kinds of value, two rules. A day — a bare `2026-10-09`, or midnight UTC,
 * which is how a due date is kept — is its own UTC day, wherever anybody is.
 * A moment — when a contact was last seen, when a sign-in was checked — is the
 * day it fell on where the business is, never the reader's clock and never the
 * UTC one. "Today", "overdue" and "this week" are all asked in these days.
 */
export function businessDayOf(value: string | Date): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  const d = typeof value === "string" ? new Date(value) : value;
  return isCalendarDate(d) ? d.toISOString().slice(0, 10) : zoneDay(d);
}

/** Whole days from the business's today to `value`'s day: 0 is today, negative is past. */
export function daysFromToday(value: string | Date): number {
  return Math.round(
    (Date.parse(`${businessDayOf(value)}T00:00:00Z`) -
      Date.parse(`${businessToday()}T00:00:00Z`)) /
      86_400_000,
  );
}

/**
 * The instant the business's `day` begins — for asking the server about
 * moments "since the start of today" in the business's terms.
 */
export function startOfBusinessDay(day: string): Date {
  const zone = formats.businessTimezone || "UTC";
  const wall = Date.parse(`${day}T00:00:00Z`);
  // How far the zone's wall clock is ahead of UTC at `t`.
  const offset = (t: number): number => {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).formatToParts(t);
      const n = (type: string) =>
        Number(parts.find((p) => p.type === type)?.value);
      return (
        Date.UTC(
          n("year"),
          n("month") - 1,
          n("day"),
          n("hour"),
          n("minute"),
          n("second"),
        ) -
        Math.floor(t / 1000) * 1000
      );
    } catch {
      return 0;
    }
  };
  // Twice, so a change of offset between the guess and the answer settles.
  return new Date(wall - offset(wall - offset(wall)));
}

/**
 * Today, this week, this month and last month, where the business is, as the
 * instants each one begins. Weeks start on Sunday.
 */
export function businessPeriodStarts(now = new Date()): {
  today: Date;
  week: Date;
  month: Date;
  lastMonth: Date;
} {
  const today = zoneDay(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const month = `${today.slice(0, 8)}01`;
  return {
    today: startOfBusinessDay(today),
    week: startOfBusinessDay(shiftDay(today, { days: -weekday })),
    month: startOfBusinessDay(month),
    lastMonth: startOfBusinessDay(shiftDay(month, { months: -1 })),
  };
}

/**
 * What a figure is written in when nobody has said.
 *
 * The person's own choice, then the business's books, then the dollar — which
 * is now only what an instance that has told us nothing falls back to, rather
 * than what three of our four markets got.
 */
const displayCurrency = () =>
  // dollar-default: the last resort for an instance that has told us nothing at
  // all — no personal choice and no currency on the business. `baseCurrency` on
  // the server is defined the same way, and this is the browser's copy of that
  // one definition rather than a fourth place guessing.
  formats.currency || formats.businessCurrency || "USD";

/** `de-DE`, `en-CA`, `en-US` — and `en-US` for a country nobody has given. */
const numberLocale = () => moneyLocale(formats.countryCode);

/** The same for what is typed into a box: the province's way, in Quebec. */
const typedLocale = () => typingLocale(formats.countryCode, formats.region);

/**
 * An amount typed into a box, read the way this business writes numbers:
 * cents, or the reason it is not an amount. See `readMoney`.
 */
export const typedMoney = (typed: string): TypedMoney =>
  readMoney(typed, typedLocale());

/** The currency the books are kept in, or empty until the business says. */
export const booksCurrency = (): string => formats.businessCurrency;

/** The business's country, two letters, or empty until it says. */
export const businessCountry = (): string => formats.countryCode;

export function setFormats(next: Partial<typeof formats>) {
  formats = { ...formats, ...next };
  // The readers of typed figures follow the business's own convention.
  setNumberLocale(typedLocale());
}

/** Cents to "$1,234.56". Money never arrives as a float and never becomes one. */
export function formatMoney(
  cents: number,
  currency = displayCurrency(),
): string {
  /**
   * A figure that is not a number is never printed as one.
   *
   * `formatMoney(undefined)` used to render "$NaN", and did — on the
   * accounting Reports screen, because the component read `cents` from a
   * response whose field is `balanceCents`. The route was right and the
   * arithmetic was right; only the property name was wrong, and no test can
   * see that. It reached a screen a business makes decisions on.
   *
   * A dash, and a complaint in the console. Never a plausible-looking
   * number: showing "$0.00" for a figure nobody computed would be the worse
   * failure, because it reads as an answer.
   */
  if (!Number.isFinite(cents)) {
    console.error("[ui] formatMoney was given", cents);
    return "—";
  }
  return new Intl.NumberFormat(numberLocale(), {
    style: "currency",
    currency,
  }).format(cents / 100);
}

/**
 * Money, short enough for a chart's scale: "$15k", "$1.2M".
 *
 * A chart axis has room for four characters and needs five labels of them. The
 * full figure belongs in the readout, where there is one of it and space for
 * it — `formatMoney` on an axis is "$15,000.00" five times over, overlapping.
 *
 * Built on `Intl` rather than by dividing and appending a symbol, so the
 * currency is the reader's and not a dollar sign written into a chart.
 */
export function briefMoney(
  cents: number,
  currency = displayCurrency(),
): string {
  if (!Number.isFinite(cents)) return "—";
  return new Intl.NumberFormat(numberLocale(), {
    style: "currency",
    currency,
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(cents / 100);
}

/**
 * A count, grouped: "12,480 entries", not "12480 entries".
 *
 * Money already goes through `Intl` and reads properly at any size. Counts
 * did not, and they are the figures that grow — a journal takes a line per
 * invoice and per payment, so a business two years in reads its own books
 * as a run of digits. Same locale as the money beside it, so a reader in
 * Berlin gets 12.480 and one in London 12,480 on the same screen.
 */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return new Intl.NumberFormat(numberLocale()).format(n);
}

/**
 * A document line's quantity, from thousandths: "1.234", "1.5", "2". Up to
 * three decimals, in the same notation as the money beside it.
 */
export function formatQuantity(milli: number): string {
  if (!Number.isFinite(milli)) return "—";
  return quantityText(milli, numberLocale());
}

/**
 * "2026-08" is a key, not a label. An axis wants "Aug".
 *
 * Here rather than beside one chart because two of them had an axis of
 * months and only one of them had this: Money's read `26/04`, which is a
 * shape nobody writes and which a British reader takes for the 26th of
 * April. It came from slicing the key, which is what you do when the
 * formatter is in another file.
 *
 * The reader's own locale for the name, and UTC for the arithmetic — the
 * key names a month and must not become the one before it on a machine
 * west of Greenwich.
 */
export function monthLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  if (!year || !month) return key;
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleString(undefined, {
    month: "short",
    timeZone: "UTC",
  });
}

/** Basis points to "8.75%". */
export function formatRate(basisPoints: number): string {
  return `${(basisPoints / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

/**
 * Whether this value is a calendar date rather than a moment in time.
 *
 * A due date, an expiry, a date of birth: somebody typed 10 September and
 * meant 10 September everywhere. Those are stored as midnight UTC, and
 * formatting midnight UTC in a timezone west of it shows the day before — an
 * insurance certificate said to expire a day early, an invoice said to be due
 * a day early, for every customer in our first market.
 *
 * A real timestamp landing on exactly midnight UTC is a one-in-86-million
 * coincidence, and shows the same day it already showed to anyone at or east
 * of UTC. The trade is worth it.
 */
function isCalendarDate(value: string | Date): boolean {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return true;
  }
  const d = typeof value === "string" ? new Date(value) : value;
  return (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  );
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "—";
  // The order somebody reads a date in is not a matter of taste — 03/04 is two
  // different days depending on where you live, and an invoice date being
  // misread by a month is a real argument with a customer.
  const locale =
    formats.dateFormat === "ISO"
      ? "en-CA"
      : formats.dateFormat === "DMY"
        ? "en-GB"
        : "en-US";
  const timeZone = isCalendarDate(value)
    ? "UTC"
    : formats.timezone || undefined;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    ...(timeZone ? { timeZone } : {}),
  }).format(d);
}

/**
 * What a control needs before it is worth offering — `{ crm: ["delete"] }`.
 *
 * Named the way `requirePermission` names it at the route, deliberately: the
 * two say the same thing about the same button, and a caller copying the
 * route's own line is far likelier to get it right than one translating it.
 */
export type Needs = Record<string, string[]>;

/**
 * Whether there is a row menu around this control.
 *
 * `MenuItem` is drawn as a menu line inside one and as a small inline action
 * outside one, and the two are different enough that guessing is not an
 * option — full width and left-aligned in a right-aligned cell is the sort
 * of wrong that nobody files and everybody notices.
 */
const InsideRowMenu = createContext(false);

/**
 * Disabled, with the reason on it, when the policy does not allow it.
 *
 * In the kit rather than at each call site, because there are several hundred
 * call sites and this is one decision. A control the person cannot use is
 * drawn dim and says why on hover, rather than being hidden — hiding teaches
 * nobody that the feature exists or that a colleague could do it for them,
 * and a screen that quietly loses half its buttons reads as broken.
 *
 * `title` rather than a live note: it is an explanation somebody goes looking
 * for once, not something that should shout on every screen.
 */
/**
 * The words, in one place.
 *
 * A checkbox has no primitive in this kit to hang `needs` on — there is no
 * `Checkbox`, and the handful that write disable themselves by asking `may`
 * directly. They were each carrying their own copy of this sentence, which is
 * how a screen ends up saying something a shade different from the screen
 * beside it about the same refusal.
 */
export const REFUSED = "Your role does not allow this.";

function blockedBy(needs: Needs | undefined): string | undefined {
  if (!needs) return undefined;
  const allowed = Object.entries(needs).every(([resource, actions]) =>
    actions.every((action) => may(resource, action)),
  );
  return allowed ? undefined : REFUSED;
}

/**
 * The same reason, said where somebody without a mouse will hear it.
 *
 * `title` draws a tooltip on hover and **says nothing at all to a screen
 * reader** — the point `ConfirmButton`'s `label` already makes a few hundred
 * lines down. A disabled control is out of the tab order too, so until this
 * the only person who could ever learn why a button was dead was the one
 * holding a pointer over it. On a product whose explicit decision is to dim
 * a control rather than hide it, *so that people learn the feature exists
 * and that a colleague could do it for them*, that is the explanation
 * reaching nobody it was written for.
 *
 * `aria-describedby` pointing at hidden text, rather than folding the reason
 * into the label: it is a description and not a name. A disabled control is
 * still reachable in a screen reader's browse mode, where the description is
 * read with it, and voice control still matches the button by the words
 * printed on it.
 */
function useBlockedReason(blocked: string | undefined) {
  const id = useId();
  return {
    describedBy: blocked ? { "aria-describedby": id } : undefined,
    note: blocked ? (
      <span id={id} className="sr-only">
        {blocked}
      </span>
    ) : null,
  };
}

/**
 * A whole form somebody may read and not change.
 *
 * `needs` existed on every control that *writes* and on none that *types*. So a
 * role holding `invoicing:["read"]` opened the invoicing settings screen — which
 * it is shown on purpose, because knowing the tax rates is part of reading an
 * invoice — and found forty-one live boxes above a row of dead buttons: a tax
 * rate's name, a letterhead to edit, every reminder's wording, five payment
 * terms. Nothing could be saved and nothing said so until the press. A walk as
 * a narrowed role is how that was found; no screenshot of the screen as its
 * owner could have shown it.
 *
 * A `fieldset` rather than a prop on each control, because HTML already does
 * this: `disabled` on a fieldset disables every control inside it, including
 * ones added next month by somebody who never read this comment. The reason is
 * said once, above the form, where it belongs — a sentence per box would be
 * forty-one copies of the same sentence.
 */
export function Writable({
  children,
  needs,
  className = "",
}: {
  children: ReactNode;
  needs: Needs;
  className?: string;
}) {
  const blocked = blockedBy(needs);
  return (
    <fieldset
      disabled={blocked !== undefined}
      className={`min-w-0 ${blocked ? "opacity-70" : ""} ${className}`}
    >
      {blocked ? (
        <p className="mb-3 text-sm" style={{ color: "var(--text-muted)" }}>
          {blocked} You can read this; changing it needs a colleague.
        </p>
      ) : null}
      {children}
    </fieldset>
  );
}

export function Button({
  children,
  variant = "primary",
  needs,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger";
  /** The permission this button's route asks for. Disabled without it. */
  needs?: Needs;
}) {
  const blocked = blockedBy(needs);
  const reason = useBlockedReason(blocked);
  /*
   * A transparent border on the filled variants, which sounds pointless and
   * is the whole fix for one environment.
   *
   * In forced colours — Windows High Contrast, and the same switch in
   * Firefox — the system replaces every colour the page chose. A button that
   * was a solid brand fill with no border keeps its words and loses its
   * shape, so on the invoices screen "New invoice" was the only control that
   * had stopped looking like one, next to two secondary buttons that kept
   * their outlines. A border declared as transparent is forced to a system
   * colour there and drawn; everywhere else it is invisible and costs a
   * pixel of nothing.
   */
  const styles = {
    primary: {
      // The shade dark enough for white text on it: brand-500 measures 3.77:1
      // against the 4.5:1 AA asks, and this is every primary button in the
      // product.
      background: "var(--brand-on-white-text)",
      color: "var(--color-neutral-50)",
      border: "1px solid transparent",
    },
    secondary: { background: "transparent", ...border, color: "var(--text)" },
    danger: {
      background: "var(--color-danger)",
      color: "white",
      border: "1px solid transparent",
    },
  }[variant];

  return (
    <>
      <button
        type="button"
        {...rest}
        {...reason.describedBy}
        disabled={rest.disabled || blocked !== undefined}
        title={blocked ?? rest.title}
        className={`rounded px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${
          variant === "secondary" ? "border" : ""
        } ${rest.className ?? ""}`}
        style={{ ...styles, ...rest.style }}
      >
        {children}
      </button>
      {reason.note}
    </>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    // The control is always the child, so the association is implicit and
    // valid HTML. The rule cannot see through the component boundary to
    // confirm that, which is why it is disabled here and nowhere else.
    /*
     * `min-w-0` is what makes this fit on a phone.
     *
     * A `Field` is nearly always a flex item — the toolbars and filter rows
     * it lives in are `flex flex-wrap` — and a flex item's `min-width` is
     * `auto`, meaning "never narrower than my content". So a field whose
     * label and input came to 288px stayed 288px in a 240px row and pushed
     * the whole page sideways. That is the single reason the settings
     * screens scrolled at 390px once the nav stopped taking the room.
     */
    // biome-ignore lint/a11y/noLabelWithoutControl: the input is passed as children
    <label className="block min-w-0 text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
      {hint ? (
        <span className="mt-1 block text-xs" style={muted}>
          {hint}
        </span>
      ) : null}
    </label>
  );
}

/**
 * A default the caller can actually override.
 *
 * `w-full` was baked in ahead of the caller's classes, and which one wins is
 * decided by the order Tailwind emits its rules — not by the order they
 * appear in the string. So `className="w-auto"` on a Select silently lost,
 * and a category filter meant to be as wide as its longest option stretched
 * across the whole toolbar. If the caller named a width, this stands aside.
 */
function withWidth(className: string | undefined): string {
  /*
   * `max-w-full` whatever the caller asked for.
   *
   * A bare `<input>` has an intrinsic width of about twenty characters, and
   * a caller naming `w-28` or `w-64` is naming a width for a screen with room
   * for it. On a 390px phone neither fits the column it is in, and a box that
   * does not fit pushes the whole page sideways — which is what the settings
   * screens were doing. A cap costs nothing anywhere it already fits.
   */
  const named = /(^|\s)(w-|min-w-|max-w-)/.test(className ?? "");
  return named ? "max-w-full" : "w-full max-w-full";
}

export function Input({
  ref,
  needs,
  figure,
  figureDecimals,
  reason: formReason,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & {
  ref?: React.Ref<HTMLInputElement>;
  /**
   * What is typed here, when it is a figure: an amount, a percentage, a
   * quantity or a rate. The box then says, under itself, why what it holds
   * cannot be read, in the same words `money.problem` gives the form's
   * button. "1,50" in such a box was read as 1 and saved; "5 dollars" as 5.
   */
  figure?: Figure;
  /** Fewer decimals than the figure's own, where fewer are stored. */
  figureDecimals?: number;
  /**
   * Why the form will not take what this box holds, when the box reads fine
   * and the fault is the form's to know: a figure left out, a discount larger
   * than what it comes off. Shown under the box as an unreadable figure's
   * reason is, and after it: what cannot be read is said first.
   */
  reason?: string;
  /**
   * The permission this box's own write asks for. Disabled without it.
   *
   * For a box whose `onChange` *is* the write — the idle timeout on the
   * compliance screen, a date that saves as it is typed — and not for one
   * that fills in a form somebody submits with a button. The button is the
   * write there, and refusing to let somebody type into a form they cannot
   * save is a worse way of telling them so.
   */
  needs?: Needs;
}) {
  const blocked = blockedBy(needs);
  const reason = useBlockedReason(blocked);
  const unread =
    (figure && typeof props.value === "string"
      ? problem(props.value, figure, figureDecimals)
      : undefined) ?? formReason;
  const unreadId = useId();
  return (
    <>
      <input
        // Text, with the decimal keyboard: a number box hands back "" for
        // "1,50" in one browser and 1.5 in the next.
        {...(figure ? { type: "text", inputMode: "decimal" as const } : {})}
        {...props}
        {...reason.describedBy}
        {...(unread
          ? { "aria-invalid": true, "aria-describedby": unreadId }
          : {})}
        ref={ref}
        disabled={props.disabled || blocked !== undefined}
        title={blocked ?? props.title}
        className={`${withWidth(props.className)} rounded border px-2 py-1.5 text-sm ${props.className ?? ""}`}
        style={{ ...raised, ...props.style }}
      />
      {unread ? (
        <span
          id={unreadId}
          role="alert"
          data-unread
          className="mt-1 block text-xs"
          style={{ color: "var(--text-danger)" }}
        >
          {unread}
        </span>
      ) : null}
      {reason.note}
    </>
  );
}

/**
 * The same box, taller.
 *
 * There was no such thing, so nine textareas across the product copied
 * `Input`'s look by hand — `--surface-raised`, `--border`, `--text`, the
 * padding, the radius — and two more copied nothing at all and therefore did
 * not match the form they sat in. A campaign body and a CSV import box, both
 * plain browser grey beside styled fields.
 *
 * Four rows by default, because the thing people type into one of these is a
 * paragraph and one row makes them scroll to reread their own sentence.
 */
export function Textarea({
  ref,
  rows = 4,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  ref?: React.Ref<HTMLTextAreaElement>;
}) {
  return (
    <textarea
      {...props}
      ref={ref}
      rows={rows}
      className={`${withWidth(props.className)} rounded border px-2 py-1.5 text-sm ${props.className ?? ""}`}
      style={{ ...raised, ...props.style }}
    />
  );
}

/**
 * A secret that is not a login.
 *
 * An API key, a webhook signing secret, a bank token. They are masked for the
 * same reason a password is — somebody is often looking at the screen — and a
 * browser reasonably concludes from `type="password"` that it has found a
 * credential worth keeping.
 *
 * It then does two harmful things. It offers to save a Stripe secret key into
 * a password vault, where it syncs to a phone and a laptop and outlives the
 * key itself. And having saved it against this site, it *autofills* it into
 * the next password box it sees — which is the sign-in screen, so the owner of
 * the business is told their password is wrong and cannot get in.
 *
 * That is not hypothetical: it happened to James within a minute of pasting a
 * key, and the two symptoms looked like unrelated faults.
 *
 * So these fields say plainly that they are not credentials, in the several
 * dialects that matter — the standard attribute, plus the opt-outs 1Password
 * and LastPass read. `autocomplete="off"` alone is widely ignored on password
 * inputs; `new-password` is the value managers actually respect for "do not
 * fill this".
 */
export function SecretInput(
  props: React.InputHTMLAttributes<HTMLInputElement>,
) {
  return (
    <Input
      {...props}
      type="password"
      autoComplete="new-password"
      // Never a useful thing to correct, and a source of noise on a key.
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore="true"
      data-form-type="other"
    />
  );
}

export function Select({
  needs,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & {
  /**
   * The permission the route behind this asks for, when choosing from it is
   * the action rather than a step towards one.
   *
   * A dropdown whose `onChange` fires a mutation is a control like any other,
   * and thirteen of them across the product were the one shape the gating
   * sweep could not touch — a status picker on a row, a policy picker beside
   * somebody's name. Choose an option, meet a 403.
   *
   * Not for a dropdown that only narrows a list or fills in a form. Those are
   * reads, and disabling a filter because somebody cannot write is nonsense.
   */
  needs?: Needs;
}) {
  const blocked = blockedBy(needs);
  const reason = useBlockedReason(blocked);
  return (
    <>
      <select
        {...props}
        {...reason.describedBy}
        disabled={props.disabled || blocked !== undefined}
        title={blocked ?? props.title}
        className={`${withWidth(props.className)} rounded border px-2 py-1.5 text-sm ${props.className ?? ""}`}
        style={{ ...raised, ...props.style }}
      />
      {reason.note}
    </>
  );
}

/**
 * Which country somebody is in, chosen rather than typed.
 *
 * It was a text box hinted `Two letters — "US", "CA", "GB"`, and the field it
 * filled is the most load-bearing one on the settings screen: it decides how
 * every figure on every document a business sends is written, which tax label
 * its receipts carry, and whether a sale into the EU is a reverse charge.
 * `UK` passed the two-letter check and resolved to plain `en`, so a British
 * business quietly kept the American conventions. `Germany` on a customer's
 * record stopped the VAT rules seeing an EU customer at all.
 *
 * It lives beside the other primitives rather than in its own file because a
 * module needs it as much as Core does: the warehouse a till stands in and
 * the tax table a shop keeps are the same field, and a picker only Core could
 * reach would have left them typed by hand.
 */
export function CountrySelect({
  value,
  onChange,
  id,
  /**
   * Whether somewhere we do not sell into may be chosen.
   *
   * Off for the business's own country — the tax regimes, the statutory
   * payroll and the compliance rules that exist at all are scoped to four
   * markets, so a fifth is a misconfiguration rather than a choice. On for a
   * customer's, who can be anywhere.
   */
  anywhere = false,
  placeholder = "Not said",
}: {
  value: string;
  onChange: (code: string) => void;
  id?: string;
  anywhere?: boolean;
  placeholder?: string;
}) {
  const served = countriesByName(SERVED);
  const rest = anywhere ? countriesByName(ELSEWHERE) : [];
  // A record typed before there was a list, or one restored from an archive,
  // keeps what it has rather than silently becoming the first option.
  const stray =
    value && !SERVED.includes(value) && !rest.includes(value) ? value : null;

  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {stray ? <option value={stray}>{countryName(stray)}</option> : null}
      {rest.length === 0 ? (
        served.map((code) => (
          <option key={code} value={code}>
            {countryName(code)}
          </option>
        ))
      ) : (
        <>
          <optgroup label="Where this product is built to sell">
            {served.map((code) => (
              <option key={code} value={code}>
                {countryName(code)}
              </option>
            ))}
          </optgroup>
          <optgroup label="Everywhere else">
            {rest.map((code) => (
              <option key={code} value={code}>
                {countryName(code)}
              </option>
            ))}
          </optgroup>
        </>
      )}
    </Select>
  );
}

/**
 * A modal, on top of the browser's own.
 *
 * `<dialog showModal()>` rather than a div with a high z-index, because the
 * browser already does the parts that are easy to get wrong and tedious to
 * test: the focus trap, returning focus to whatever opened it, Escape, the
 * inert backdrop, and keeping the whole thing out of the accessibility tree
 * while it is closed. A hand-rolled overlay is fifty lines to reimplement
 * badly.
 *
 * Escape and a backdrop click both close it. That is the browser's `cancel`
 * event for the first and an explicit check for the second — a click landing
 * on the dialog element itself rather than on its contents happened on the
 * backdrop, since the contents fill the box.
 */
/**
 * How wide a dialog gets.
 *
 * A confirmation and an HTML editor are both dialogs and are not the same
 * shape. Named sizes rather than a free className, so every dialog in the
 * product is one of three widths.
 */
const dialogWidths = {
  md: "max-w-lg",
  lg: "max-w-3xl",
  xl: "max-w-5xl",
} as const;

export function Dialog({
  title,
  open,
  onClose,
  size = "md",
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  size?: keyof typeof dialogWidths;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  /*
   * Where you were before the dialog, so you are put back there after it.
   *
   * A browser restores focus to whatever opened a dialog when `close()`
   * runs — but this one is unmounted rather than closed, so by the time
   * `open` is false the element is gone and nothing runs. Focus landed on
   * `<body>`: no ring anywhere, the screen reader back at the top of the
   * document, and the next Tab continuing from wherever Chrome happened to
   * leave its marker.
   *
   * Declared above the effect that opens the dialog, because effects run in
   * order and `showModal()` moves focus inside — captured after it, this
   * would remember the Close button.
   */
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement as HTMLElement | null;
    return () => {
      // Not if it has gone: a dialog that deletes the row it was opened
      // from leaves a button that is no longer in the document.
      if (opener.current?.isConnected) opener.current.focus();
    };
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // showModal() on an already-open dialog throws, and close() on a closed
    // one is a no-op that still fires nothing — so both are guarded.
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  if (!open) return null;

  return (
    // The keyboard route out is Escape, which the browser fires as `cancel` and
    // is handled directly below. The rule wants a key handler beside every
    // click handler and cannot see that this one already has the better
    // version of it — a backdrop is not reachable by keyboard in the first
    // place, because the modal traps focus inside itself.
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled by onCancel
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      /*
        `m-auto` is doing real work. A native dialog centres itself with
        `margin: auto`, and the CSS reset sets `margin: 0` on everything —
        so without this it opens pinned to the top-left corner of the screen.
      */
      className={`m-auto w-full ${dialogWidths[size] ?? dialogWidths.md} rounded border p-0 backdrop:bg-black/50`}
      /*
        `color` is not decoration here. The browser's own stylesheet gives a
        dialog `color: CanvasText`, which resolves to black whatever the page's
        theme variables say — so in dark mode the whole dialog rendered black
        text on a dark panel. Every other surface inherits from the body and
        never hits this.
      */
      style={{ ...raised, color: "var(--text)" }}
      aria-label={title}
    >
      <div
        className="flex items-center justify-between border-b px-4 py-3"
        style={border}
      >
        <p className="font-medium">{title}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="link-muted text-lg leading-none"
        >
          ×
        </button>
      </div>
      {/*
        `text-left` is not decoration. A dialog renders where it was written,
        and these are written inside the thing that opens them — a confirm in
        a table's actions column sits inside a `text-right` cell and inherited
        it, so the message came out ragged down the left while its own heading
        above it did not.
      */}
      <div className="p-4 text-left">{children}</div>
    </dialog>
  );
}

/**
 * Asking before something destructive, without the browser's own dialog.
 *
 * `window.confirm` was doing this in the Users console and nowhere else the
 * business looks. It blocks the whole tab, it cannot be styled, it ignores dark
 * mode, and on the screen that hands access around it made the most serious
 * actions the product has look like a script error. Settings had already grown
 * its own two-step button; this is that idea, once, so a third screen does not
 * invent a fourth version.
 *
 * The message says what will happen rather than "are you sure" — somebody
 * removing a person at half past four should not have to guess whether the
 * invoices they raised go with them. That copy already existed and is kept
 * verbatim; only the thing that shows it has changed.
 */
export function ConfirmButton({
  children,
  title,
  message,
  confirmLabel = "Yes, do it",
  danger = false,
  disabled = false,
  className,
  label,
  needs,
  variant,
  unavailable,
  refusal,
  about,
  onConfirm,
}: {
  children: ReactNode;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
  /** What the question is asked about: see `ConfirmDialog`. */
  about?: unknown;
  /**
   * Why this cannot be done at all, when it cannot: the trigger is disabled
   * and says so. A fully credited invoice went on offering a credit note,
   * and the question it opened was about "the full $0.00".
   */
  unavailable?: string;
  /** Why what is in the dialog cannot be confirmed: see `ConfirmDialog`. */
  refusal?: string;
  /**
   * The permission the route behind this asks for. Without it the trigger is
   * disabled and the dialog never opens — being asked to confirm something
   * the server is going to refuse is worse than not being offered it.
   */
  needs?: Needs;
  /**
   * What this trigger is, when its own words are not enough.
   *
   * Two cases. An icon on its own says nothing to somebody who has not met
   * it and nothing at all to a screen reader — and `title` here is the
   * dialog's heading rather than the button's. And a word that is right in
   * its row and ambiguous on its screen: six rows of "Delete" are six
   * identical names, so each one says which group it means.
   *
   * Read by both shapes. This said "only read when no `variant` is set, since
   * a full `Button` carries its own words" — true of the code for about a day,
   * and untrue from the moment the full button started passing it on. A comment
   * claiming a prop is ignored is a comment that stops anybody passing it.
   *
   * **The visible word goes first.** `Remove Alice`, not `Remove the subscriber
   * Alice`: the name has to *contain* the words printed on the control, because
   * somebody driving the screen by voice says what they can see. WCAG calls it
   * Label in Name, and rephrasing the visible word fails it however much better
   * the rephrasing reads.
   */
  label?: string;
  /** Set to render a full Button rather than the small inline link. */
  variant?: "primary" | "secondary" | "danger";
  /** May answer with a promise, which the dialog waits for. */
  onConfirm: () => unknown;
}) {
  const [asking, setAsking] = useState(false);
  const blocked = blockedBy(needs) ?? unavailable;
  const stopped = disabled || blocked !== undefined;
  const reason = useBlockedReason(blocked);
  const ask = () => setAsking(true);

  return (
    <>
      {variant ? (
        // `needs` rather than the computed `blocked`: the full button already
        // knows how to be refused, and saying it twice is how the two drift.
        <>
          <Button
            variant={variant}
            needs={needs}
            disabled={disabled || unavailable !== undefined}
            title={unavailable}
            // A full button carries its own words, and three of them on one
            // screen carry the same ones. `label` was read only by the
            // inline trigger; it belongs here too.
            aria-label={label}
            {...(unavailable ? reason.describedBy : undefined)}
            onClick={ask}
          >
            {children}
          </Button>
          {/* Button says a missing permission itself; this is the other reason. */}
          {unavailable && !blockedBy(needs) ? reason.note : null}
        </>
      ) : (
        <>
          <button
            type="button"
            disabled={stopped}
            title={blocked ?? label}
            aria-label={label}
            {...reason.describedBy}
            className={className ?? "text-xs link-muted"}
            style={danger ? { color: "var(--text-danger)" } : undefined}
            onClick={ask}
          >
            {children}
          </button>
          {reason.note}
        </>
      )}
      <ConfirmDialog
        title={title}
        message={message}
        confirmLabel={confirmLabel}
        danger={danger}
        refusal={refusal}
        about={about}
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={onConfirm}
      />
    </>
  );
}

/**
 * The question itself, for a caller that opens it from somewhere other than
 * a button of its own: an item in a row's menu, which closes as it is pressed.
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = "Yes, do it",
  danger = false,
  refusal,
  about,
  needs,
  open,
  onClose,
  onConfirm,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /**
   * What the question is asked about, when the dialog holds something that
   * can be changed: the amount typed into it. The server's refusal was about
   * the last answer, so a change here takes it down. It stayed otherwise,
   * saying "more than is left" above an amount that no longer was.
   */
  about?: unknown;
  /** The permission the route behind the confirm button asks for. */
  needs?: Needs;
  /**
   * Why what is in the dialog cannot be confirmed as it stands. The confirm
   * button is disabled and the reason is written above it, so an amount the
   * server will refuse is refused where it was typed.
   */
  refusal?: string;
  open: boolean;
  onClose: () => void;
  /**
   * Answer with a promise and the dialog waits for it: closed once it is
   * kept, left open with the reason if it is not. The dialog used to close
   * on the press, so a refusal arrived on the page behind it, after the
   * amount that caused it had gone.
   */
  onConfirm: () => unknown;
}) {
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  const refusalId = useId();
  // Asked afresh each time: the last refusal is not this question's.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `about` is the trigger
  useEffect(() => {
    if (open) setFailed(null);
  }, [open, about]);
  /*
   * Focus stays in the dialog after a refusal. The confirm button is disabled
   * while it waits, a disabled button cannot hold focus, and the browser
   * handed it to the page behind a modal: the next Tab started from nowhere.
   * It goes to what can be corrected, or to the refusal when nothing can.
   */
  const box = useRef<HTMLDivElement>(null);
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!failed) return;
    (
      box.current?.querySelector<HTMLElement>("input, select, textarea") ??
      said.current
    )?.focus();
  }, [failed]);
  return (
    <Dialog title={title} open={open} onClose={onClose}>
      <div ref={box} className="flex flex-col gap-(--gap-stack)">
        <p className="text-sm">{message}</p>
        {refusal ? (
          <Warning>
            <span id={refusalId}>{refusal}</span>
          </Warning>
        ) : null}
        {failed ? (
          <div ref={said} tabIndex={-1}>
            <ErrorNote error={failed} />
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            needs={needs}
            disabled={refusal !== undefined || waiting}
            aria-describedby={refusal ? refusalId : undefined}
            onClick={() => {
              const done = onConfirm();
              if (!(done instanceof Promise)) return onClose();
              setFailed(null);
              setWaiting(true);
              done.then(onClose, setFailed).finally(() => setWaiting(false));
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * The heading above a panel or a section of one.
 *
 * Written three different ways before this existed — `text-sm` here, `text-lg`
 * there, and in one module an `<h2>` with no class at all, which renders at
 * whatever size the browser picks and looked nothing like the rest of the
 * product.
 *
 * The level is a prop because it is a different question from the size. A
 * heading inside a section that already has one must be an `h3` for anybody
 * reading with a screen reader, and hand-rolled headings picked the tag that
 * looked right instead, which is how a module ended up with `h3` where every
 * other module has `h2`.
 */
export function SectionHeading({
  children,
  level = 2,
  hint,
  trailing,
}: {
  children: ReactNode;
  level?: 2 | 3;
  hint?: ReactNode;
  /** Drawn at the right-hand end: a Close, an Export, a row of small links. */
  trailing?: ReactNode;
}) {
  const Tag = level === 3 ? "h3" : "h2";
  return (
    /*
     * It wraps, and the heading may shrink.
     *
     * A heading beside its own action is two things that both want their
     * full width, and at 320 CSS pixels — the width WCAG's reflow criterion
     * measures, which is a 400% zoom on a laptop as often as it is a small
     * phone — they did not fit. The row pushed the page sideways on three
     * screens rather than putting the action on a second line.
     */
    <div className="mb-(--gap-toolbar) flex flex-wrap items-baseline gap-(--gap-tight)">
      <Tag className="min-w-0 font-semibold text-sm">{children}</Tag>
      {hint ? (
        <span className="text-xs" style={muted}>
          {hint}
        </span>
      ) : null}
      {/*
       * Anything after the hint is pushed to the right-hand end. A panel with
       * a Close or an Export beside its title was being built by hand six
       * different ways — `mb-3 flex items-center justify-between` four times,
       * its `items-baseline` twin three more, and a version with no margin at
       * all six times. It is the same row as this one with something on the
       * end, so it is this row with something on the end.
       */}
      {trailing ? <div className="ml-auto">{trailing}</div> : null}
    </div>
  );
}

/**
 * A label and the number under it — the row across the top of every dashboard.
 *
 * Rebuilt by every module that has a dashboard, at four different sizes. The
 * size is the decision this exists to make once; the tone is the shop's, which
 * had already found that a figure sometimes has to read as good or bad while
 * its label stays as quiet as every other label on the row.
 */
export function StatFigure({
  label,
  value,
  tone = "plain",
  hint,
  size = "md",
}: {
  label: ReactNode;
  value: ReactNode;
  tone?: "plain" | "good" | "bad";
  hint?: ReactNode;
  /** "md" (default) is the four-tile dashboard row's text-2xl. "sm" is for a
   * denser grid, where blowing up small numbers that large wrecks the layout. */
  size?: "sm" | "md";
}) {
  const colour =
    tone === "good"
      ? { color: "var(--text-success)" }
      : tone === "bad"
        ? { color: "var(--text-danger)" }
        : undefined;
  return (
    <div>
      <p className="text-xs" style={muted}>
        {label}
      </p>
      <p
        className={`money mt-1 font-semibold ${size === "sm" ? "text-sm" : "text-2xl"}`}
        style={colour}
      >
        {value}
      </p>
      {hint ? (
        <p className="mt-0.5 text-xs" style={muted}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The root of a screen, and the reason a screen no longer chooses its own.
 *
 * Forty-six route files used four different root wrappers between them —
 * `space-y-4`, `grid gap-4`, `grid gap-6`, `flex gap-6` — and six vertical
 * rhythms across the app, `space-y-4` sixty times against `space-y-1`
 * forty-three. None of that was a decision; it was whatever the last screen
 * was copied from.
 *
 * `width` is the one thing a screen legitimately differs on. A list wants the
 * window; a settings form at full width is a line of text a metre long, and
 * only two of the forty-six constrained themselves.
 */
export function Page({
  children,
  width = "full",
  className = "",
  editor = false,
}: {
  children: ReactNode;
  /** `full` for lists and dashboards, `prose` for forms and settings. */
  width?: "full" | "prose";
  className?: string;
  /**
   * This page is somewhere somebody types, and losing it would matter.
   *
   * `useUnsaved` watches for a real edit and needs to know where the editor
   * ends — the contact and company forms open *beside* their list, so
   * typing in the list's filter box must not arm a guard about the form. A
   * marker on the page the editor already renders, rather than a wrapper
   * around it: a wrapper reindents the whole form and makes an
   * eight-hundred-line diff out of one idea.
   */
  editor?: boolean;
}) {
  return (
    <div
      data-editor={editor ? "" : undefined}
      className={`flex flex-col gap-(--gap-stack) ${width === "prose" ? "max-w-3xl" : ""} ${className}`}
    >
      {children}
    </div>
  );
}

/**
 * The row of controls above a list.
 *
 * Fifteen distinct spellings did this job — `mt-3 flex flex-wrap items-end
 * gap-2` eight times, `mt-3 flex flex-wrap gap-2` four, and eleven one-offs.
 * The variation carried no meaning: every one of them was a search box, some
 * filters and a button.
 *
 * `items-end` rather than `items-center`, because a toolbar mixes bare
 * controls with labelled ones and it is the baselines that should line up,
 * not the middles of boxes with different heights.
 */
export function Toolbar({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`app-toolbar flex flex-wrap items-start gap-(--gap-toolbar) ${className}`}
    >
      {children}
    </div>
  );
}

export function Card({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  // Same rule as the inputs above: a caller that names its own padding gets
  // it, rather than losing to whichever rule Tailwind happened to emit last.
  const padding = /(^|\s)p-/.test(className) ? "" : "p-(--pad-panel)";
  return (
    <div className={`rounded-md border ${padding} ${className}`} style={raised}>
      {children}
    </div>
  );
}

export function Table({
  headers,
  children,
  label,
}: {
  headers: (string | { label: string; money?: boolean })[];
  children: ReactNode;
  /**
   * What this table is, where a screen has more than one.
   *
   * A screen reader lists the tables on a page and moves between them, so
   * two unnamed ones are "table" and "table" — the journal screen and the
   * policies screen both put a reader in that position. Optional, because
   * a screen with one table has already named it in the heading above.
   */
  label?: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="app-table w-full text-sm" aria-label={label}>
        <thead>
          <tr className="border-b text-left" style={border}>
            {headers.map((h, i) => {
              const label = typeof h === "string" ? h : h.label;
              const money = typeof h !== "string" && h.money;
              return (
                <th
                  // By position, not by label: a checkbox column and an
                  // actions column both carry "" and collided as React keys,
                  // which logged as a console error on every screen with
                  // both. `headers` is a literal passed by the caller and
                  // never reordered, so the index is stable.
                  // biome-ignore lint/suspicious/noArrayIndexKey: order is fixed by the caller
                  key={i}
                  className={`py-2 font-medium ${money ? "money" : ""}`}
                >
                  {label}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Row({ children }: { children: ReactNode }) {
  return (
    <tr className="border-b" style={border}>
      {children}
    </tr>
  );
}

export function Empty({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="rounded border p-8 text-center" style={border}>
      <p className="font-medium">{title}</p>
      {/*
        A div, not a paragraph. `children` is a ReactNode and callers pass
        blocks — a paragraph of their own, a link, a button offering the thing
        that is missing — and a <p> inside a <p> is invalid markup the browser
        silently reshapes, which is how the Forms empty state came to have its
        explanation sitting outside the box that was supposed to hold it.
      */}
      {children ? (
        <div className="empty-note mt-1 text-sm" style={muted}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function Loading({
  /**
   * How long to wait before saying anything, in milliseconds.
   *
   * A request that answers in twenty milliseconds does not want a word about
   * it: a spinner that appears and vanishes inside one frame reads as a
   * flicker, which is why the shell used to render nothing at all while it
   * waited. That was right for the fast case and wrong for every other one —
   * on a phone on mobile data it made the product a blank rectangle for
   * seconds, which is indistinguishable from broken.
   *
   * So neither. Nothing for a fifth of a second, then a word. Under a fifth
   * nobody sees it; over one, nobody is left wondering.
   */
  after = 0,
}: {
  after?: number;
} = {}) {
  const [show, setShow] = useState(after === 0);
  useEffect(() => {
    if (after === 0) return;
    const timer = setTimeout(() => setShow(true), after);
    return () => clearTimeout(timer);
  }, [after]);

  if (!show) return null;
  return (
    <p className="text-sm" style={muted}>
      Loading…
    </p>
  );
}

/**
 * One place where a failed request becomes something a person can act on.
 *
 * 403 is worth distinguishing: the difference between "you cannot do this" and
 * "something broke" is the difference between asking an administrator and
 * filing a bug.
 */
export function ErrorNote({ error }: { error: unknown }) {
  // Nothing failed, so nothing to say. A caller that forgot its own guard
  // drew "Something went wrong" on a screen that had not been touched.
  if (!error) return null;
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as { status: number }).status
      : 0;
  // The server's own sentence beats anything guessed from a status code —
  // except for 401 and 403, where the useful advice is about the person
  // rather than the request.
  const fromServer =
    error && typeof error === "object" && "serverMessage" in error
      ? (error as { serverMessage?: string }).serverMessage
      : undefined;
  /*
   * "not found" is what a route says to a log, and it reached the screen.
   *
   * A bookmark to a record somebody has since deleted drew the page's own
   * title above the server's two words: **"Contacts not found"**, which
   * reads as the Contacts screen being missing rather than one contact. The
   * commonest way to land here is an old link, and the answer to that is a
   * sentence rather than a status.
   *
   * Only when the server said nothing better. A route that names what is
   * missing has said something worth keeping, and this must not talk over
   * it.
   */
  const bareNotFound =
    status === 404 && (!fromServer || /^not found\.?$/i.test(fromServer));
  /*
   * A 403 that names the permission beats the flat sentence.
   *
   * `requirePermission` answered a bare "forbidden", so this said "Your role
   * does not allow this" for every refusal — right when there is nothing better
   * and wrong when there is. It now says what it wanted, and the case that
   * showed why is the till: a role holding every `pos` permission is refused
   * because the catalogue behind the screen is the Shop's. "Your role does not
   * allow this" sent that person to look at the till's permissions, which were
   * fine. "this needs shop: read" sends them to the right place.
   *
   * The flat sentence stays for a refusal that says nothing useful — the old
   * "forbidden", or a module that has not been rebuilt yet.
   */
  const named =
    status === 403 && fromServer && !/^forbidden\.?$/i.test(fromServer.trim())
      ? fromServer
      : undefined;
  const message =
    status === 403
      ? (named ?? "Your role does not allow this.")
      : status === 401
        ? "Your session has expired. Sign in again."
        : bareNotFound
          ? "This is not here any more. It may have been deleted, or the link may be out of date."
          : (fromServer ??
            unreachableMessage(error) ??
            "Something went wrong. Try again.");
  /*
   * `role="alert"`, and it is the whole difference between a message and a
   * message somebody receives.
   *
   * This is only ever drawn after something failed — `{save.error ?
   * <ErrorNote … /> : null}`, in two hundred and fifty-nine places. It
   * appears below the button that was just pressed, in red, and until now
   * it said nothing to anybody working by ear: the press did nothing, the
   * page looked unchanged, and the reason was a paragraph they had no way
   * to know had arrived.
   */
  return <Warning role="alert">{message}</Warning>;
}

/**
 * A sentence in the colour of something being wrong.
 *
 * `ErrorNote` is for an error object and decides the words itself. This is for
 * words we chose — "give the formula a name first", "records are past their
 * deletion date and the purge is not running", "that automation is gone".
 *
 * They were the same four lines of markup written out 23 times, and the reason
 * is worth keeping: `ErrorNote` reads its sentence off `serverMessage`, so a
 * hand-made `new Error("give it a name")` or a plain string falls straight
 * through to "Something went wrong. Try again." — the one message that helps
 * nobody, covering the one that would have. Making `ErrorNote` fall back to
 * `error.message` instead would print "POST /api/x failed" to customers across
 * 375 call sites, so the answer is a second door rather than a wider one.
 */
export function Warning({
  children,
  className = "",
  role,
}: {
  children: ReactNode;
  className?: string;
  /**
   * `alert` when this appeared because something just failed.
   *
   * Left off by default on purpose. Most of the twenty-two warnings in the
   * product are standing notes — a setting that is off, a period that is
   * closed — and they are on the screen when it draws. An alert region
   * announces what it already holds, so marking those up would read a list
   * of warnings at somebody every time they arrived anywhere.
   */
  role?: "alert";
}) {
  // ui-drift-ignore: the primitive the rule points at
  return (
    <p
      role={role}
      className={`text-sm ${className}`}
      style={{ color: "var(--text-danger)" }}
    >
      {children}
    </p>
  );
}

/** Invoice and quote states, coloured the way people read them. */
export function StatusBadge({ status }: { status: string }) {
  const tone: Record<string, string> = {
    paid: "var(--text-success)",
    open: "var(--text-info)",
    partial: "var(--text-warning)",
    overdue: "var(--text-danger)",
    draft: "var(--text-muted)",
    void: "var(--text-muted)",
  };
  return (
    <span
      className="rounded px-1.5 py-0.5 text-xs font-medium"
      style={{ color: tone[status] ?? "var(--text-muted)" }}
    >
      {status}
    </span>
  );
}

export interface Tab {
  id: string;
  label: string;
  /** A count, when the strip is also a summary — what invoices uses it for. */
  badge?: ReactNode;
}

/**
 * Which tab an id actually selects.
 *
 * Separated from `Tabs` below and exported so the rule can be tested as
 * itself — see `tabs.test.tsx`. It is also what a caller uses to work out
 * which panel to render, so the strip and the panel can never disagree about
 * which tab is showing.
 *
 * An id naming no tab falls back to the first rather than to nothing. Screens
 * keep the active tab in the URL, so a bookmark outlives the tab it names;
 * falling back to nothing would answer a saved link with a working tab strip
 * above an empty panel. No tabs at all is the one case that resolves to
 * nothing, because there is no tab to be honest about.
 */
export function activeTab(tabs: Tab[], active: string): Tab | undefined {
  return tabs.find((t) => t.id === active) ?? tabs[0];
}

/**
 * One tab strip, rather than one per screen that wants tabs.
 *
 * The caller owns the active id rather than this holding it in state, so a
 * detail screen can keep it in the URL and a deep link can open the tab it
 * names.
 *
 * `trailing` is for what the dashboard puts at the right-hand end of its own
 * strip — its "Arrange" button. Lifted with the markup rather than left
 * behind, because a strip that cannot carry it would have sent the dashboard
 * back to its own copy on the first screen that needed one.
 */
export function Tabs({
  tabs,
  active,
  onChange,
  trailing,
}: {
  tabs: Tab[];
  active: string;
  onChange: (id: string) => void;
  trailing?: ReactNode;
}) {
  const current = activeTab(tabs, active);
  return (
    /*
     * `data-tab-strip` is a handle, not a style.
     *
     * Every tab here changes `?tab=` and draws a different screen's worth of
     * UI, and the browser walk only ever saw the one a screen opens on — the
     * other tabs were as unchecked as an unopened row menu. Plain buttons are
     * right (see `aria-current` below) and plain buttons are unfindable, so
     * the strip says what it is.
     *
     * An attribute rather than a class name, because `check-classes` asks
     * every class to emit a rule and is right to: a class that styles nothing
     * is usually a typo in a Tailwind name, and it caught these two the first
     * time they were written.
     */
    <div
      data-tab-strip
      className="flex flex-wrap items-center gap-1 border-b"
      style={border}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          /*
           * Which one you are on, said rather than coloured.
           *
           * The selected tab was a border colour and a text colour and
           * nothing else — visible, and invisible to anybody not looking at
           * it. `aria-current` rather than `role="tab"` with `aria-selected`:
           * that role comes with a keyboard model — arrows, Home, End — that
           * this does not implement, and the row menu went without
           * `role="menu"` for the same reason until it had the keys. `page` rather than
           * `true` because each tab is a URL somebody can be sent.
           */
          aria-current={tab.id === current?.id ? "page" : undefined}
          // Marked, because `trailing` renders inside the strip too: the
          // dashboard's Arrange control sits beside the tabs and is not one,
          // which the browser walk found by pressing it and asking why it had
          // not become selected.
          data-tab
          className="-mb-px border-b-2 px-3 py-2 text-sm"
          style={
            tab.id === current?.id
              ? {
                  // The border may be brand-500; the *text* may not.
                  // brand-500 on the light surface measures 3.78:1 against the
                  // 4.5:1 AA asks for text this size, so the selected tab —
                  // the one word on the strip that says where you are — was
                  // the hardest thing on it to read. A border is a graphical
                  // object at 3:1 and passes; text is not.
                  borderColor: "var(--color-brand-500)",
                  color: "var(--text-brand)",
                }
              : { borderColor: "transparent", ...muted }
          }
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.badge !== undefined ? (
            <span className="ml-1.5 text-xs tabular-nums" style={muted}>
              {tab.badge}
            </span>
          ) : null}
        </button>
      ))}
      {trailing ? <div className="ml-auto">{trailing}</div> : null}
    </div>
  );
}

export {
  CustomFieldEditor,
  CustomFields,
  CustomValues,
} from "./custom-fields";
export { PageActions, PageSubtitle } from "./page-header";

/**
 * A row's "…" menu, drawn where nothing can clip it.
 *
 * ## The bug this exists to kill
 *
 * James, 22 September: *"There is a UI issue when clicking the 3 dots to add
 * questions and other options."* On the CRM's forms list, and on three other
 * screens with the same control, for one reason that has nothing to do with
 * any of them.
 *
 * `Table` above wraps every table in `<div className="overflow-x-auto">`, so
 * a narrow screen scrolls sideways instead of bursting the layout. That is
 * right, and it is also a clipping context — and CSS says a box that is not
 * `visible` on one axis cannot stay `visible` on the other, so `overflow-x:
 * auto` quietly makes the vertical axis `auto` too. An absolutely-positioned
 * panel hanging off the last row is therefore cut off at the table's bottom
 * edge, and a menu on the right-hand column is cut off sideways as well.
 *
 * Every fix that stays inside the table is worse than the bug. Turning
 * overflow off loses the horizontal scroll that narrow screens need; raising
 * the z-index does nothing, because clipping is not a stacking question and
 * no z-index has ever escaped an `overflow: hidden`.
 *
 * So the panel is not in the table. It is portalled to `document.body` and
 * positioned `fixed` against the trigger's own rectangle, which puts it
 * outside every ancestor that could clip it, on any screen, for good.
 *
 * ## Why it closes on scroll
 *
 * A fixed panel measured once does not follow the thing it belongs to. It
 * could be re-measured on every scroll frame; closing is less code and is
 * what the platform's own menus do. Somebody who scrolls has moved on.
 *
 * ## Flipping
 *
 * A menu on the last row of a long table has no room beneath it, which is
 * exactly where this was first noticed. If the space below is too small it
 * opens upward instead, and the measurement is against the viewport rather
 * than the table, because the viewport is now what constrains it.
 */
/**
 * One line of a row menu — Void, Credit, Send, Delete.
 *
 * A component rather than a class name, because the class name could not
 * carry a permission. Invoices and quotes keep their whole vocabulary of
 * destructive and money-moving actions in these menus, and every one of them
 * was a bare `<button className="menu-item">` that the policy could not
 * reach: a bookkeeper opened the menu, pressed Void, and found out from a
 * 403.
 *
 * Disabled with the reason on hover, the same as `Button`, rather than
 * removed from the menu. A menu that is a different length for different
 * people is a menu nobody can be told how to use.
 *
 * ## Two shapes, decided here rather than at the call site
 *
 * It is also the only primitive a small inline action can be, because it is
 * the only one that takes `needs` and does not draw a full button — so
 * eighty-eight of these now sit in a table cell rather than in a menu, and
 * `.menu-item` is `display: block; width: 100%; text-align: left`. A row's
 * last cell is right-aligned and often holds two of them; as a menu line
 * each one takes the full width and its own line, and left-aligns itself in
 * a cell that asked for the opposite.
 *
 * So the shape is read from whether there is a menu around it. `RowMenu`
 * says so, nothing else does, and no call site has to know: the alternative
 * was a prop on eighty-eight of them across three repositories, which is
 * eighty-eight chances to forget. The inline form also keeps a 24px target,
 * which the menu line got from its padding and a bare button never had.
 */
export function MenuItem({
  children,
  needs,
  unavailable,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  needs?: Needs;
  /** Why this cannot be done at all, when it cannot: dimmed, and says so. */
  unavailable?: string;
}) {
  const blocked = blockedBy(needs) ?? unavailable;
  const reason = useBlockedReason(blocked);
  const inMenu = useContext(InsideRowMenu);
  return (
    <>
      <button
        type="button"
        {...rest}
        {...reason.describedBy}
        // Only inside a menu: a `menuitem` with no menu around it is a
        // violation of its own, and this is an inline action on six screens.
        role={inMenu ? "menuitem" : undefined}
        disabled={rest.disabled || blocked !== undefined}
        title={blocked ?? rest.title}
        className={`${inMenu ? "menu-item" : "menu-item-inline"} ${rest.className ?? ""}`}
      >
        {children}
      </button>
      {reason.note}
    </>
  );
}

export function RowMenu({
  label,
  children,
  open: controlled,
  onOpenChange,
}: {
  /** For the trigger's accessible name: "More for Contact us". */
  label: string;
  /** Given a `close` to call, so an item can act and dismiss in one handler. */
  children: (close: () => void) => ReactNode;
  /**
   * Optional, for a menu whose owner also closes it from somewhere the render
   * prop cannot reach — a mutation's `onSuccess`, which is where invoices and
   * quotes dismiss theirs after the server has agreed. Pass both or neither.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const open = controlled ?? uncontrolled;
  const setOpen = useCallback(
    (next: boolean) => {
      setUncontrolled(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  /*
   * Focus goes back to the trigger before the panel is taken away.
   *
   * Unmounting the panel while an item had focus dropped it to the body, so a
   * keyboard user was thrown to the top of the page after every row action.
   * Worse, an item that opens a dialog let the dialog record the body as its
   * opener, so closing that dialog lost focus a second time. Doing it here,
   * synchronously, means the dialog finds the trigger focused instead.
   */
  const close = useCallback(() => {
    if (panel.current?.contains(document.activeElement)) {
      trigger.current?.focus();
    }
    setOpen(false);
  }, [setOpen]);

  // Measure after paint, so the panel's own height is known and the decision
  // to flip is made against a real number rather than an estimate.
  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const button = trigger.current.getBoundingClientRect();
    const height = panel.current?.offsetHeight ?? 0;
    const below = window.innerHeight - button.bottom;
    const flip = height > 0 && below < height + 8 && button.top > below;
    setAt({
      top: flip ? button.top - height - 6 : button.bottom + 6,
      right: window.innerWidth - button.right,
    });
  }, [open]);

  /*
   * Into the panel, not past it.
   *
   * The panel is drawn through a portal on `document.body`, so it sits at the
   * end of the document however near the trigger it looks. Tab from the
   * trigger therefore went to the next row rather than into the menu, and the
   * only way to reach Void or Delete without a mouse was to tab through every
   * remaining control on the screen. Escape and returning focus to the
   * trigger were already here; this is the other half of them.
   */
  useEffect(() => {
    if (!open) return;
    panel.current
      ?.querySelector<HTMLElement>("button:not([disabled])")
      ?.focus();
  }, [open]);

  /*
   * Every control in the panel is an item of the menu, whoever drew it.
   *
   * `MenuItem` says so itself. A confirmation's trigger and a plain button a
   * module wrote do not, and a `menu` holding anything but `menuitem` is the
   * violation this panel went without a role to avoid. After every render,
   * because the items change while it is open.
   */
  useLayoutEffect(() => {
    if (!open) return;
    for (const item of panel.current?.querySelectorAll("button, a[href]") ??
      []) {
      item.setAttribute("role", "menuitem");
    }
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        trigger.current?.focus();
        return;
      }
      /*
       * The keys the role promises: arrows that wrap, Home, End, and a
       * letter for the next item that starts with it. Tab still walks the
       * items and leaves by the end, as it did.
       */
      if (!panel.current?.contains(document.activeElement)) return;
      const items = [
        ...panel.current.querySelectorAll<HTMLElement>(
          "button:not([disabled]), a[href]",
        ),
      ];
      const at = items.indexOf(document.activeElement as HTMLElement);
      const letter =
        e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
          ? e.key.toLowerCase()
          : "";
      const after = [...items.slice(at + 1), ...items.slice(0, at + 1)];
      const to =
        e.key === "ArrowDown"
          ? items[(at + 1) % items.length]
          : e.key === "ArrowUp"
            ? items[(at - 1 + items.length) % items.length]
            : e.key === "Home"
              ? items[0]
              : e.key === "End"
                ? items.at(-1)
                : letter.trim()
                  ? after.find((item) =>
                      item.textContent?.trim().toLowerCase().startsWith(letter),
                    )
                  : undefined;
      if (!to) return;
      // Or the page scrolls under the arrow, and a scroll closes the menu.
      e.preventDefault();
      to.focus();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panel.current?.contains(target)) return;
      if (trigger.current?.contains(target)) return;
      close();
    };
    // Capture, because a scroller between here and the window may stop the
    // event bubbling — and the table this sits in is one.
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="link-muted px-1"
        aria-label={`More for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="more-horizontal" size={16} />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={panel}
              className="menu-panel"
              // Tab past the last item leaves the menu, so the menu goes.
              // Only when focus has somewhere to be: Safari blurs to nothing
              // on a mouse press, and closing then would eat the click.
              onBlur={(e) => {
                const to = e.relatedTarget as Node | null;
                if (!to) return;
                if (panel.current?.contains(to)) return;
                if (trigger.current?.contains(to)) return;
                setOpen(false);
              }}
              /*
               * A menu, now that it behaves as one.
               *
               * It claimed the role for months with buttons in it, which axe
               * calls critical: `menu` may only contain `menuitem`. Then it
               * claimed nothing, because `menuitem` promises arrows, Home
               * and End, and a role that lies is worse than none. So a
               * screen reader heard an unnamed run of buttons after "More
               * for INV-0042", with no word that a menu had opened or how
               * many things were in it. The keys are above now, every
               * control in here is a `menuitem`, and the role is true.
               */
              role="menu"
              aria-label={`More for ${label}`}
              style={{
                position: "fixed",
                // Until the first measurement lands the panel is placed off
                // screen rather than at 0,0 — one frame in the top-left
                // corner is a flicker somebody notices every single time.
                top: at ? at.top : -9999,
                right: at ? at.right : 0,
                zIndex: 60,
              }}
            >
              <InsideRowMenu.Provider value={true}>
                {children(close)}
              </InsideRowMenu.Provider>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
