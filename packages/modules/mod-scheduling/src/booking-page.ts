/**
 * The page a customer books on.
 *
 * Scheduling had the whole booking API and nowhere for the person doing the
 * booking to go: /book fell through to the business's own application, so a
 * customer met a sign-in form. Server-rendered like the storefront and the
 * customer portal, for the same reason — this runs on a phone, on a bad
 * signal, sometimes with scripts blocked.
 */

import {
  CUSTOMER_THEME_CSS,
  type CustomerTheme,
  customerThemeSwitch,
  themeAttribute,
} from "@sentrello/module-sdk";

import { type Credit, creditFooter } from "@sentrello/db/credit";
import { HONEYPOT_FIELD } from "@sentrello/module-sdk";

const html = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

/**
 * A price, in the business's own currency and its own way of writing one.
 *
 * Both were fixed here: every call passed no currency at all, so the default
 * stood and a British salon's public booking page offered a cut at `$45.00`.
 * The locale was hardcoded on top of it, so a German practice read
 * `€45.00` where Germany writes `45,00 €`. Scheduling stores a price and no
 * currency, so the business's base currency is the answer — the same one the
 * invoice for that booking is raised in.
 */
export function money(
  cents: number,
  currency = "USD",
  locale = "en-US",
): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(
    cents / 100,
  );
}

const STYLE = `
/* Ink, paper and the switch come from the platform, so light and dark mean
   the same on a booking as on an invoice. The brand and the two signal
   colours are this page's own. */
${CUSTOMER_THEME_CSS}
:root { --brand:#2a807b; --brand-ink:#2a807b; --problem:#b42318; --good:#1f7a4d; }
@media (prefers-color-scheme: dark) {
  /* The daylight brand, red and green sit near 3:1 on this background;
     these measure past 4.5:1. */
  :root:not([data-theme="light"]) { --brand-ink:#4aa8a2; --problem:#ef8377; --good:#45a374; }
}
:root[data-theme="dark"] { --brand-ink:#4aa8a2; --problem:#ef8377; --good:#45a374; }
.page-tools { display:flex; justify-content:flex-end; margin-bottom:1rem; }
* { box-sizing: border-box; }
body { font:16px/1.6 system-ui,-apple-system,sans-serif; color:var(--ink);
  background:var(--bg); margin:0; padding:3rem 1.5rem; }
main { max-width:38rem; margin:0 auto; }
main.wide { max-width:64rem; }
/* Inside somebody else's page there is no room for a page margin, and the
   card is already the frame. */
body.embed { padding:0; }
body.embed .book { border:0; border-radius:0; margin-bottom:1rem; }
body.embed main.wide { max-width:none; }
h1 { font-size:1.5rem; margin:0 0 .25rem; }
h2 { font-size:1.05rem; margin:2rem 0 .75rem; }
.sub { color:var(--muted); margin:0 0 2rem; }
.item { border:1px solid var(--line); border-radius:.5rem; padding:1rem 1.25rem;
  margin-bottom:.75rem; display:flex; justify-content:space-between; align-items:center; gap:1rem; }
/* The words go, the button does not.

   A flex item will not shrink below its content, so the row squeezed the one
   thing that could not take it: "Choose a time" wrapped to two lines on every
   card, and because each button then sized to its own wrapped text, five
   buttons had five different left edges. The text column shrinks instead —
   a sentence is built to wrap and a three-word button is not. */
.item > div:first-child { min-width: 0; }
/* On a phone the card stacks.

   Side by side, a 390px card left the words about 160 pixels — "Basic
   Manners — six week course" over two lines and its description over five.
   The button is the thing somebody came to press, so it gets its own line
   and the full width, and the service gets to be readable above it. */
@media (max-width: 30rem) {
  .item { flex-direction: column; align-items: stretch; gap: .75rem; }
  .item a.go { text-align: center; }
}
.price { font-variant-numeric:tabular-nums; font-weight:600; }
.muted { color:var(--muted); font-size:.875rem; }
.credit { margin-top:2rem; font-size:.8125rem; color:var(--muted); }
.credit a { color:var(--muted); }
a.go, button { font:inherit; font-weight:600; padding:.55rem 1rem; border:0;
  border-radius:.375rem; background:var(--brand); color:#fff; cursor:pointer;
  text-decoration:none; display:inline-block; white-space:nowrap; }
.slots { display:flex; flex-wrap:wrap; gap:.5rem; margin:0 0 1.5rem; border:0; padding:0; }
.sr { position:absolute; width:1px; height:1px; margin:-1px; overflow:hidden; clip-path:inset(50%); }
.slots label { cursor:pointer; }
/* Hidden from sight, not from assistive technology: a zero-sized or
   transparent control drops out of the accessibility tree entirely, and the
   times are the only thing on this page worth choosing. */
.slots input { position:absolute; width:1px; height:1px; margin:-1px;
  padding:0; border:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
.slots span { display:inline-block; padding:.55rem 1rem; border:1px solid var(--line);
  border-radius:.375rem; font-weight:500; }
.slots input:checked + span { background:var(--brand); color:#fff; border-color:var(--brand); }
/* Keyboard users must still see where they are once the radio itself is hidden. */
.slots input:focus-visible + span { outline:2px solid var(--brand); outline-offset:2px; }
.confirm { margin-top:.5rem; }
.problem { color:var(--problem); font-weight:500; margin:0 0 1rem; }
/* The tick before the words: one target, and where somebody looks for it. */
label.tick { display:flex; align-items:center; gap:.5rem; }
label.tick input { width:auto; margin:0; }
select { font:inherit; width:100%; padding:.55rem .7rem; margin-top:.25rem;
  border:1px solid var(--line); border-radius:.375rem; background:var(--bg); color:var(--ink); }
/* Moving a booking is one press per time, so the times are buttons rather than
   radios somebody has to choose and then confirm. */
button.slot { background:var(--bg); color:inherit; border:1px solid var(--line);
  font-weight:500; }
button.slot:hover { border-color:var(--brand); }
.go.danger { background:transparent; color:var(--problem); border:1px solid var(--problem); }
label { display:block; margin-bottom:.75rem; font-size:.9rem; }
input, textarea { font:inherit; width:100%; padding:.55rem .7rem; margin-top:.25rem;
  border:1px solid var(--line); border-radius:.375rem; background:var(--bg); color:var(--ink); }
.days { display:flex; flex-wrap:wrap; gap:.5rem; margin-bottom:1.25rem; }
.days a { padding:.4rem .7rem; border:1px solid var(--line); border-radius:.375rem;
  text-decoration:none; color:inherit; font-size:.9rem; }
.days a[aria-current="page"] { border-color:var(--brand); color:var(--brand-ink); font-weight:600; }
/* A day with nothing free is shown and not offered: days that vanish read as
   a page that has not finished loading. */
.days .none { padding:.4rem .7rem; border:1px dashed var(--line); border-radius:.375rem;
  font-size:.9rem; color:var(--muted); }
.ok { color:var(--good); }
.hp { position:absolute; left:-9999px; }

/* The booking card: who you are booking with, which day, which time.
   Three columns on a desktop and one on a phone, because a seven-wide month
   grid beside a list of times is unreadable on a 375px screen. */
.book { display:grid; grid-template-columns:13rem minmax(17rem,1fr) 20rem;
  border:1px solid var(--line); border-radius:.75rem; overflow:hidden;
  margin-bottom:2rem; }
.book > * { padding:1.25rem; min-width:0; }
.book .who, .book .cal { border-right:1px solid var(--line); }
.book .who h1 { font-size:1.15rem; margin:.35rem 0 .6rem; }
.book .who p { margin:0 0 .35rem; }
.book .who .line { display:flex; gap:.45rem; color:var(--muted); font-size:.875rem; }
@media (max-width:60rem) {
  .book { grid-template-columns:1fr; }
  .book .who, .book .cal { border-right:0; border-bottom:1px solid var(--line); }
}

.cal-head { display:flex; align-items:center; justify-content:space-between;
  margin:0 0 .75rem; }
.cal-head strong { font-size:1.05rem; font-weight:600; }
.cal-head .muted { font-weight:400; }
.cal-head a, .cal-head .off { display:inline-block; padding:.15rem .5rem;
  text-decoration:none; color:inherit; border-radius:.25rem; font-size:1.1rem; }
.cal-head a:hover { background:var(--line); }
.cal-head .off { color:var(--muted); opacity:.35; }
.grid { display:grid; grid-template-columns:repeat(7,1fr); gap:.25rem; text-align:center; }
.grid .dow { font-size:.7rem; letter-spacing:.06em; color:var(--muted); padding:.4rem 0; }
.grid a, .grid .day { display:block; padding:.55rem 0; border-radius:.375rem;
  font-variant-numeric:tabular-nums; text-decoration:none; font-size:.9rem; }
/* Open days are the only ones worth pressing, so they are the only ones that
   look pressable. A closed day stays legible but plainly inert. */
.grid a { color:var(--ink); font-weight:600;
  background:color-mix(in srgb, var(--brand) 14%, transparent); }
.grid a:hover { background:color-mix(in srgb, var(--brand) 28%, transparent); }
.grid a[aria-current="date"] { background:var(--brand); color:#fff; }
.grid .day { color:var(--muted); opacity:.45; }

.when { display:flex; align-items:center; justify-content:space-between;
  gap:.5rem; margin:0 0 .75rem; }
.when strong { font-size:1rem; }
.clock { display:inline-flex; border:1px solid var(--line); border-radius:.375rem;
  overflow:hidden; font-size:.75rem; }
.clock a { padding:.25rem .55rem; text-decoration:none; color:var(--muted); }
.clock a[aria-current="true"] { background:var(--brand); color:#fff; font-weight:600; }
/* Three across on a desktop, two on a phone — James's call, and it keeps a
   morning's worth of times on one screen instead of a scroll. */
.times { display:grid; grid-template-columns:repeat(3,1fr); gap:.4rem;
  border:0; padding:0; margin:0; }
@media (max-width:60rem) { .times { grid-template-columns:repeat(2,1fr); } }
.times label { cursor:pointer; }
.times input { position:absolute; width:1px; height:1px; margin:-1px;
  padding:0; border:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
.times span { display:block; text-align:center; padding:.5rem .25rem;
  border:1px solid var(--line); border-radius:.375rem; font-size:.85rem;
  font-weight:500; font-variant-numeric:tabular-nums; }
.times input:checked + span { background:var(--brand); color:#fff; border-color:var(--brand); }
.times input:focus-visible + span { outline:2px solid var(--brand); outline-offset:2px; }
`;

function page(
  title: string,
  body: string,
  opts: {
    wide?: boolean;
    embed?: boolean;
    /** The page's own address and the reader's choice, for the switch. */
    path?: string;
    theme?: CustomerTheme;
    /** The business's credit line, from `creditFor`; none when left out. */
    credit?: Credit | null;
  } = {},
): string {
  const classes = [opts.wide ? "wide" : "", opts.embed ? "embed" : ""]
    .filter(Boolean)
    .join(" ");
  return `<!doctype html>
<html lang="en"${themeAttribute(opts.theme)}><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(title)}</title>
<style>${STYLE}</style>
</head><body${opts.embed ? ' class="embed"' : ""}><main${
    classes ? ` class="${classes}"` : ""
  }>${
    // Never on an embed: it is somebody else's page and this is our cookie.
    opts.path && !opts.embed
      ? `<div class="page-tools">${customerThemeSwitch(opts.path, opts.theme)}</div>`
      : ""
  }${body}${creditFooter(opts.credit ?? null)}</main></body></html>`;
}

interface BookableService {
  id: string;
  name: string;
  description: string | null;
  durationMinutes: number;
  priceCents: number;
  locationKind?: string | null;
  locationDetail?: string | null;
}

/**
 * What the postal code field is called where the business trades.
 *
 * "Postcode" is the British word and this product is sold into the United
 * States first, where a customer filling in a booking form expects "ZIP code".
 * Getting it wrong on the one page a stranger fills in is a small thing that
 * reads as somebody else's software.
 *
 * Taken from the business's locale, which this page already carries for the
 * money format — there is no country on these args and adding one to answer a
 * label would be plumbing for a word. `en-US` is the default, which is both the
 * first market and the right guess when nothing is set.
 */
export function postalLabel(locale = "en-US"): string {
  const tag = locale.toLowerCase();
  if (tag.startsWith("en-us")) return "ZIP code";
  if (tag.endsWith("-gb")) return "Postcode";
  return "Postal code";
}

export function servicesPage(
  services: BookableService[],
  businessName: string,
  currency = "USD",
  locale = "en-US",
  credit: Credit | null = null,
): string {
  if (services.length === 0) {
    return page(
      businessName,
      `<h1>${html(businessName)}</h1>
<p class="muted">There is nothing available to book at the moment.</p>`,
      { credit },
    );
  }

  const items = services
    .map(
      (s) => `<div class="item">
  <div>
    <strong>${html(s.name)}</strong>
    <div class="muted">${s.durationMinutes} minutes${
      s.priceCents > 0 ? ` · ${money(s.priceCents, currency, locale)}` : ""
    }</div>
    ${s.description ? `<div class="muted">${html(s.description)}</div>` : ""}
  </div>
  <a class="go" href="/book/${html(s.id)}">Choose a time</a>
</div>`,
    )
    .join("\n");

  return page(
    `Book with ${businessName}`,
    `<h1>${html(businessName)}</h1>
<p class="sub">Choose what you would like to book.</p>${items}`,
    { credit },
  );
}

/**
 * Times are rendered in the business's timezone with the zone named.
 *
 * A customer in another one needs to know which nine o'clock is meant, and
 * "9:00 AM MDT" answers that without asking them to work anything out.
 */
function slotLabel(iso: string, timeZone: string, clock: Clock): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: clock === "12",
  }).format(new Date(iso));
}

/** Twelve-hour or twenty-four; the customer's choice, kept in the URL. */
export type Clock = "12" | "24";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `2026-08` a month either way, staying on real calendar months. */
export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}

function monthTitle(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTH_NAMES[(m ?? 1) - 1]} <span class="muted">${y}</span>`;
}

/** Which weekday `YYYY-MM-01` falls on, Sunday being 0. */
function firstWeekday(month: string): number {
  return new Date(`${month}-01T12:00:00Z`).getUTCDay();
}

function daysInMonth(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, m ?? 1, 0)).getUTCDate();
}

/** Where it happens, said the way a customer would say it. */
function locationLine(kind?: string | null, detail?: string | null): string {
  const named: Record<string, string> = {
    in_person: "In person",
    phone: "Phone call",
    video: "Video call",
    customer: "At your address",
  };
  const label = named[kind ?? "in_person"] ?? "In person";
  return detail ? `${label} · ${detail}` : label;
}

/**
 * The month grid.
 *
 * A day is a link only when something is free on it. The alternative — every
 * day clickable, most of them landing on "nothing available" — is how a
 * customer decides the business has no time for them and closes the tab.
 */
function monthGrid(args: {
  month: string;
  openDays: Set<string>;
  selected: string;
  href: (params: { date?: string; month?: string }) => string;
}): string {
  const cells: string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(
    (d) => `<div class="dow">${d.toUpperCase()}</div>`,
  );
  for (let i = 0; i < firstWeekday(args.month); i += 1) {
    cells.push("<div></div>");
  }
  for (let day = 1; day <= daysInMonth(args.month); day += 1) {
    const date = `${args.month}-${String(day).padStart(2, "0")}`;
    if (!args.openDays.has(date)) {
      cells.push(`<div class="day" aria-disabled="true">${day}</div>`);
      continue;
    }
    cells.push(
      `<a href="${args.href({ date, month: args.month })}"${
        date === args.selected ? ' aria-current="date"' : ""
      }>${day}</a>`,
    );
  }
  return `<div class="grid">${cells.join("")}</div>`;
}

export function slotsPage(args: {
  service: BookableService;
  businessName: string;
  credit?: Credit | null;
  /** The business's own currency and its own way of writing a number. */
  currency?: string;
  locale?: string;
  timeZone: string;
  date: string;
  /** The month the grid is showing, `YYYY-MM`. */
  month: string;
  /** Days in that month with at least one time free. */
  openDays: string[];
  /** No arrow back past this one — there is nothing to book in the past. */
  minMonth: string;
  /** The last month with anything in it, or null when nothing bounds it. */
  maxMonth?: string | null;
  slots: string[];
  /** Twelve-hour clock unless the customer asked otherwise. */
  clock?: Clock;
  /** What the business asks before the appointment. */
  questions?: {
    id: string;
    label: string;
    kind: string;
    options: string[] | null;
    required: boolean;
  }[];
  /** What went wrong last time they pressed it. */
  problem?: string | null;
  /** When a course can be booked in one go: how many, and how often. */
  recurring?: { max: number; interval: string } | null;
  /**
   * The private link this page was opened with, if any.
   *
   * It has to travel with every link and the form, or picking a different day
   * drops the credential and the customer lands on a page that does not know
   * what they were booking.
   */
  linkToken?: string | null;
  /** Framed on somebody else's website: no page margin, no chrome. */
  embed?: boolean;
  /**
   * Where the appointment happens, when it happens at the customer's address.
   *
   * Asked here so somebody outside the area is told before they have filled
   * anything else in, and said plainly — a refusal with no reason reads as a
   * broken form.
   */
  address?: { required: boolean; area: string } | null;
}): string {
  const { service, businessName, timeZone, date, month, slots } = args;
  const clock: Clock = args.clock === "24" ? "24" : "12";

  /** Where this page lives: a private link keeps its own address. */
  const base = args.linkToken
    ? `/book/link/${encodeURIComponent(args.linkToken)}`
    : `/book/${encodeURIComponent(service.id)}`;

  /**
   * Every link on this page carries the whole state.
   *
   * Which day, which month, which clock — a page with no scripting has
   * nowhere else to keep them, and dropping one means pressing "24h" quietly
   * sends the customer back to today.
   */
  const href = (params: { date?: string; month?: string; clock?: Clock }) => {
    const q = new URLSearchParams();
    q.set("date", params.date ?? date);
    q.set("month", params.month ?? month);
    const c = params.clock ?? clock;
    if (c === "24") q.set("clock", "24");
    return html(`${base}?${q}`);
  };

  const zone =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value ?? timeZone;

  const previous = shiftMonth(month, -1);
  /*
   * And a stop at the far end, which this never had.
   *
   * The arrow back has been disabled at the current month since this page was
   * written. The arrow forward was not, so a visitor could step on for years and
   * be shown an empty grid — and an empty grid reads as "fully booked", which is
   * the misreading the day fallback exists to prevent. How far ahead a service may
   * be booked is honoured as of 5 October 2026, so there is a last month to stop
   * at.
   */
  const following = shiftMonth(month, 1);
  const nav = `<span>${
    previous < args.minMonth
      ? '<span class="off" aria-hidden="true">&lsaquo;</span>'
      : `<a href="${href({ month: previous })}" aria-label="Previous month">&lsaquo;</a>`
  }${
    args.maxMonth && following > args.maxMonth
      ? '<span class="off" aria-hidden="true">&rsaquo;</span>'
      : `<a href="${href({ month: following })}" aria-label="Next month">&rsaquo;</a>`
  }</span>`;

  const chosen = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(`${date}T12:00:00Z`));

  /**
   * A time is chosen, not submitted.
   *
   * Submitting straight from the time button meant a customer who had not yet
   * filled the form got a validation bubble and lost the time they had picked
   * — nothing on the page showed what they had chosen. Radios keep the choice
   * visible until they confirm, and need no scripting to do it.
   */
  const times =
    slots.length === 0
      ? `<p class="muted">Nothing free on this day. Pick another from the calendar.</p>`
      : `<fieldset class="times"><legend class="sr">Choose a time</legend>${slots
          .map((s, i) => {
            // aria-label, not the wrapping text: without it the control is
            // announced by its value, and the value is a UTC timestamp.
            const label = slotLabel(s, timeZone, clock);
            return `<label><input type="radio" name="startsAt" value="${html(s)}" form="book" aria-label="${html(
              label,
            )}"${i === 0 ? " checked" : ""} required><span>${html(label)}</span></label>`;
          })
          .join("")}</fieldset>`;

  return page(
    `Book ${service.name} — ${businessName}`,
    `<div class="book">
  <div class="who">
    <p class="muted">${html(businessName)}</p>
    <h1>${html(service.name)}</h1>
    <div class="line">${service.durationMinutes} minutes</div>
    ${service.priceCents > 0 ? `<div class="line">${html(money(service.priceCents, args.currency, args.locale))}</div>` : ""}
    <div class="line">${html(locationLine(service.locationKind, service.locationDetail))}</div>
    <div class="line">${html(zone)}</div>
    ${service.description ? `<p class="muted">${html(service.description)}</p>` : ""}
  </div>
  <div class="cal">
    <div class="cal-head"><strong>${monthTitle(month)}</strong>${nav}</div>
    ${monthGrid({ month, openDays: new Set(args.openDays), selected: date, href })}
  </div>
  <div class="pick">
    <div class="when">
      <strong>${html(chosen)}</strong>
      <span class="clock"><a href="${href({ clock: "12" })}" aria-current="${clock === "12"}">12h</a><a href="${href(
        { clock: "24" },
      )}" aria-current="${clock === "24"}">24h</a></span>
    </div>
    ${args.problem ? `<p class="problem">${html(args.problem)}</p>` : ""}
    ${times}
  </div>
</div>

<form id="book" method="post" action="${html(base)}">
  <h2>Your details</h2>
  <label>Name <input name="name" required autocomplete="name"></label>
  <label>Email <input type="email" name="email" required autocomplete="email"></label>
  <label>Phone <input name="phone" autocomplete="tel"></label>
${
  args.address
    ? `<label>Address <textarea name="address" rows="2" autocomplete="street-address"${
        args.address.required ? " required" : ""
      }></textarea></label>
  <label>${html(postalLabel(args.locale))} <input name="postcode" autocomplete="postal-code"${
    args.address.required ? " required" : ""
  }></label>
  ${
    args.address.area
      ? `<p class="muted">We come to you in ${html(args.address.area)}.</p>`
      : ""
  }`
    : ""
}${
  args.recurring && args.recurring.max > 1
    ? `<label>How many? <select name="repeat">${Array.from(
        { length: args.recurring.max },
        (_, i) =>
          `<option value="${i + 1}">${
            i === 0
              ? "Just this one"
              : /*
                 * "3 fortnights in a row" is not a sentence anybody in the
                 * first market would say, and there is no American singular
                 * for it — so the every-two-weeks case names the gap rather
                 * than pluralizing a unit nobody uses.
                 */
                args.recurring?.interval === "fortnightly"
                ? `${i + 1} times, every two weeks`
                : `${i + 1} ${args.recurring?.interval === "monthly" ? "months" : "weeks"} in a row`
          }</option>`,
      ).join("")}</select></label>
  `
    : ""
}<label>Anything we should know? <textarea name="notes" rows="2"></textarea></label>
${(args.questions ?? []).map((question) => questionField(question)).join("\n  ")}
  <input class="hp" type="text" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off" aria-hidden="true">
  ${
    slots.length === 0
      ? `<p class="muted">Choose a day with times free before booking.</p>`
      : `<button type="submit" class="confirm">Confirm booking</button>`
  }
</form>
${args.embed ? "" : '<p class="muted"><a href="/book">All services</a></p>'}`,
    { wide: true, embed: args.embed, credit: args.credit },
  );
}

/**
 * One booking question, as a field.
 *
 * Plain HTML with a `required` attribute where the business asked for one —
 * the same answer is checked again on the server, because a required attribute
 * is a courtesy to the customer and not a control.
 */
function questionField(question: {
  id: string;
  label: string;
  kind: string;
  options: string[] | null;
  required: boolean;
}): string {
  const name = `q_${html(question.id)}`;
  const label = html(question.label);
  const required = question.required ? " required" : "";

  if (question.kind === "textarea") {
    return `<label>${label} <textarea name="${name}" rows="2"${required}></textarea></label>`;
  }
  if (question.kind === "checkbox") {
    // The tick comes before the words, because that is where somebody looks
    // for it, and the whole thing is one target to press.
    return `<label class="tick"><input type="checkbox" name="${name}"${required}> ${label}</label>`;
  }
  if (question.kind === "select") {
    const options = (question.options ?? [])
      .map(
        (option) => `<option value="${html(option)}">${html(option)}</option>`,
      )
      .join("");
    return `<label>${label} <select name="${name}"${required}><option value="">Choose one</option>${options}</select></label>`;
  }
  const type = question.kind === "phone" ? "tel" : "text";
  return `<label>${label} <input type="${type}" name="${name}"${required}></label>`;
}

export function confirmedPage(args: {
  businessName: string;
  credit?: Credit | null;
  serviceName: string;
  startsAt: string;
  timeZone: string;
  email: string | null;
  /** What became of a course: how many were taken, and which were not free. */
  series?: { booked: number; missed: string[] } | null;
  /** Where they can move or cancel it themselves, if they were given one. */
  manageUrl?: string | null;
  /**
   * Whether anybody has agreed to it.
   *
   * A service set to "requires confirmation" makes its bookings `pending`,
   * and this page said "You are booked in" regardless — so the one screen
   * whose whole job is telling a customer what just happened told them the
   * opposite of the truth. Found on 2026-09-27.
   */
  pending?: boolean;
  /**
   * Whether this instance can send mail at all.
   *
   * A self-hosted instance may have none configured, and the adapter it falls
   * back to drops the message with a line in the log. So this page told a
   * customer a confirmation was on its way to them, and then pointed them at
   * replying to it — about an email nobody sent. Undefined means yes, because
   * every caller that knows passes the answer.
   */
  mailWorks?: boolean;
}): string {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: args.timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(args.startsAt));

  return page(
    args.pending
      ? `Requested — ${args.businessName}`
      : `Booked — ${args.businessName}`,
    `<h1 class="ok">${
      args.pending ? "We have your request" : "You are booked in"
    }</h1>
<p><strong>${html(args.serviceName)}</strong><br>${html(when)}</p>
${
  args.pending
    ? `<p>Nothing is booked yet — somebody here has to say yes to this one. We
are holding that time for you, and you will hear from us as soon as it is
agreed.</p>`
    : ""
}
${
  args.series && args.series.booked > 1
    ? `<p>${args.series.booked} appointments ${
        args.pending ? "requested" : "booked"
      }, starting with this one.</p>`
    : ""
}
${
  args.series && args.series.missed.length > 0
    ? `<p class="muted">${args.series.missed.length} of the dates you asked for
were already taken, so they were left out. Ring us and we will find times for
them.</p>`
    : ""
}
${
  args.email && args.mailWorks !== false
    ? `<p class="muted">${
        args.pending ? "We have emailed" : "A confirmation is on its way to"
      } ${html(args.email)}.</p>`
    : ""
}
${
  args.manageUrl
    ? `<p><a class="go" href="${html(args.manageUrl)}">${
        args.pending
          ? "See or cancel this request"
          : "Change or cancel this booking"
      }</a></p>
<p class="muted">Keep that link — it is how you ${
        args.pending ? "reach this" : "move this"
      } without ringing up.</p>`
    : args.mailWorks === false
      ? `<p class="muted">Need to change it? Ring us and we will sort it out.</p>`
      : `<p class="muted">Need to change it? Reply to that email and we will sort it out.</p>`
}`,
    { credit: args.credit },
  );
}

/**
 * The page a customer manages their own booking on.
 *
 * No account, no password: the link they were emailed is the credential, the
 * same way a shared invoice works. It shows what they booked, offers the times
 * they could move to, and lets them cancel — which is the alternative to
 * ringing up during working hours, and to not turning up.
 */
export function managePage(args: {
  businessName: string;
  credit?: Credit | null;
  serviceName: string;
  startsAt: string;
  timeZone: string;
  status: string;
  token: string;
  slots: string[];
  /** The days offered, and which one the slots above belong to. */
  days?: { date: string; label: string; free: number }[];
  showing?: string;
  /**
   * Whether it is still early enough to move it, and what to say when it is
   * not. Set by the route from one rule, so the page and the post agree.
   */
  canChange?: boolean;
  cutoffHours?: number;
  message?: string | null;
  /** The rest of the course, when this appointment is part of one. */
  series?: { remaining: number; index?: number | null; total?: number } | null;
  /** The unified account page, when this customer has one. */
  /** Their own address and their choice of colours, for the switch. */
  path?: string;
  theme?: CustomerTheme;
}): string {
  const when = (iso: string, withDay = true) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: args.timeZone,
      ...(withDay ? { weekday: "long", day: "numeric", month: "long" } : {}),
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: withDay ? "short" : undefined,
    }).format(new Date(iso));

  if (args.status === "cancelled") {
    return page(
      `Canceled — ${args.businessName}`,
      `<h1>That booking is canceled</h1>
<p><strong>${html(args.serviceName)}</strong><br>${html(when(args.startsAt))}</p>
<p class="muted">Nothing further is needed. Book again whenever suits.</p>`,
      { path: args.path, theme: args.theme, credit: args.credit },
    );
  }

  const options = args.slots
    .map(
      (slot) =>
        `<button class="slot" name="startsAt" value="${html(slot)}">${html(when(slot, false))}</button>`,
    )
    .join("");

  /*
   * Which day to look at, as links rather than a calendar.
   *
   * The page offered the booking's own day and nothing else, so "move it"
   * meant "move it by an hour" — and a customer who needed next week had to
   * ring. Each day is a link carrying `?date=`, which works with no
   * JavaScript and makes every offer a real address somebody can send to
   * themselves. A day with nothing free is shown greyed rather than hidden:
   * absent days read as a page that has not loaded.
   */
  const dayLinks = (args.days ?? [])
    .map((day) => {
      const here = day.date === args.showing;
      // `aria-current` is what the stylesheet already marks the chosen day
      // with, and what a screen reader announces — one attribute, both jobs.
      return day.free === 0
        ? `<span class="none">${html(day.label)}</span>`
        : `<a href="/booking/manage/${html(args.token)}?date=${html(day.date)}"${here ? ' aria-current="page"' : ""}>${html(day.label)}</a>`;
    })
    .join("");

  const cutoff = args.cutoffHours ?? 24;
  const moveIt =
    args.canChange === false
      ? `<p class="muted">It is less than ${cutoff} hours away, so it can no
longer be moved online. Ring us and we will do what we can.</p>`
      : `${dayLinks ? `<div class="days">${dayLinks}</div>` : ""}
${
  options
    ? `<form method="post" action="/booking/manage/${html(args.token)}/reschedule">
<div class="slots">${options}</div>
</form>`
    : `<p class="muted">Nothing is free that day. Try another above, or ring us
and we will find a time.</p>`
}`;

  return page(
    args.status === "pending"
      ? `Your request — ${args.businessName}`
      : `Your booking — ${args.businessName}`,
    `<h1>${args.status === "pending" ? "Your request" : "Your booking"}</h1>
${args.message ? `<p class="ok">${html(args.message)}</p>` : ""}
<p><strong>${html(args.serviceName)}</strong>${
      /*
       * Which session of the course this is.
       *
       * `seriesIndex` has been written on every booking in a series since
       * courses were built — "which one of the series this is, from 1" — and read
       * by nothing. So somebody holding a reminder for one of six weekly
       * sessions could not tell which one they were looking at: the only thing
       * this page said about the course was how many were left.
       */
      args.series?.index && args.series.total
        ? ` <span class="muted">session ${args.series.index} of ${args.series.total}</span>`
        : ""
    }<br>${html(when(args.startsAt))}</p>
${
  args.status === "pending"
    ? `<p class="muted">Waiting on us. The time is held for you until it is
agreed, and you can still move or cancel it below.</p>`
    : ""
}

<h2>Move it</h2>
${moveIt}

<h2>Or cancel</h2>
<form method="post" action="/booking/manage/${html(args.token)}/cancel">
  <button class="go danger">Cancel this booking</button>
</form>
${
  args.series && args.series.remaining > 0
    ? `<form method="post" action="/booking/manage/${html(args.token)}/cancel?series=1" class="confirm">
  <button class="go danger">Cancel this and the other ${args.series.remaining} in the course</button>
</form>
<p class="muted">Cancelling one leaves the rest of the course in place.</p>`
    : ""
}
${
  /*
   * No account link on this page, ever.
   *
   * It is a credential for whoever owns the email address that was typed into the
   * booking form, and nothing in that form proves the typist owns it:
   * `upsertContact` matches an existing CRM contact by email and mints a portal
   * token for one that had none. So this printed a working `/account/:token` on a
   * page authenticated by a *booking's* manage token — book an appointment in a
   * customer's name, open your own manage page, follow the link, read their
   * invoices and orders.
   *
   * The confirmation email still carries it, and that is the right channel: it goes
   * to the address itself, which is the only evidence here that anybody controls
   * it.
   */
  ""
}`,
    { path: args.path, theme: args.theme, credit: args.credit },
  );
}

/** A slot that has gone while the customer was deciding. */
export function takenPage(businessName: string, serviceId: string): string {
  return page(
    `Just taken — ${businessName}`,
    `<h1>That time has just gone</h1>
<p>Someone booked it while you were filling this in. Nothing has been
confirmed and you have not been charged.</p>
<p><a class="go" href="/book/${html(serviceId)}">Pick another time</a></p>`,
  );
}

/**
 * Too fast, said as a page rather than as a status code.
 *
 * These are addresses a person is looking at in a browser, so a bare 429 is a
 * white screen to somebody who clicked twice. The limit is there for a script;
 * the page is there for the one real customer who trips it.
 */
export function tooFastPage(businessName: string): string {
  return page(
    businessName,
    `<h1>One moment</h1>
<p>That came through a few too many times in a row, so we have paused for a
minute. Nothing has been lost.</p>
<p class="muted">Wait a moment and try again, or ring ${html(businessName)} and
they can do it for you.</p>`,
  );
}

/**
 * A link that no longer works.
 *
 * Said plainly, with what to do next. The alternative is a 404, which reads to
 * the customer as "you have the wrong address" and sends them looking for a
 * typo that is not there.
 */
export function expiredLinkPage(businessName: string): string {
  return page(
    businessName,
    `<h1>That link has expired</h1>
<p>It was good for a limited time or a limited number of bookings, and it has
reached the end of one of those.</p>
<p class="muted">Ask ${html(businessName)} for a new one, and they can send
another in a moment.</p>`,
  );
}
