import { auth } from "@sentrello/auth";
import { and, asc, db, eq, inArray, isNull, schema, sql } from "@sentrello/db";
import {
  type Credit,
  creditFooter,
  creditFor,
  SENTRELLO_CREDIT,
} from "@sentrello/db/credit";
import { creditedAgainst } from "@sentrello/db/documents";
import {
  earlyPaymentTerms,
  invoiceState,
  lineAmountCents,
} from "@sentrello/db/money";
import {
  businessIdentity,
  buyerFor,
  deadLinkPage,
  moneyLocale,
} from "@sentrello/db/portal";
import { bandsAsPrinted } from "@sentrello/db/tax-places";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { calendarDay, callerKey, rateLimit } from "@sentrello/module-sdk";
import {
  dateLocale,
  registrationNumbers,
} from "@sentrello/module-sdk/money-locale";
import { exemptionReasonFor } from "./einvoice";
import { type Template, templateFor } from "./templates";

/**
 * One document, on a link, with no account anywhere.
 *
 * Two things that most invoicing products get wrong, and this gets right.
 *
 * **A link per document, not per customer.** The customer portal already lets
 * somebody see everything they owe; this is for the single invoice attached to
 * an email, which is what people actually click. They are different needs and
 * a business uses both.
 *
 * **A read receipt.** A business chasing an unpaid invoice is in a completely
 * different conversation depending on whether the customer has opened it, and
 * "I never received it" is the most common thing said on that call. Recording
 * the first open answers it without anybody having to be believed.
 */

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * A figure written the way the business that sent it writes figures.
 *
 * `en-US` for everybody was the American way of writing a European number:
 * Germany reads `1.279,97 €` and France `1 279,97 €`, and a Canadian
 * invoicing in dollars was shown `CA$1,279.97` — the form you use when you
 * are *not* in Canada. The seller's convention rather than the reader's,
 * because this is the seller's document.
 */
function money(cents: number, currency = "USD", locale = "en-US"): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
  }).format(cents / 100);
}

function day(value: Date | string | null, locale?: string): string {
  return calendarDay(value, dateLocale(locale), {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** The company and address lines under the customer's name. */
function buyerLines(
  buyer: { company: string | null; address: string | null } | null | undefined,
): string {
  if (!buyer) return "";
  const lines = [buyer.company, ...(buyer.address ?? "").split("\n")]
    .map((l) => l?.trim())
    .filter(Boolean) as string[];
  return lines.map((l) => `<br>${esc(l)}`).join("");
}

/** Quantity is stored in thousandths; "1.5" reads better than "1.500". */
function quantity(milli: number): string {
  const value = milli / 1000;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

const STYLE = `
/* Light only, deliberately. This is a document — the business's own accent
   colour runs through it, chosen against white, and a dark scheme would put
   that arbitrary colour on a near-black ground where nothing guarantees it
   can be read. Paper stays paper; the portal, which is a page, follows the
   reader's scheme. */
:root{color-scheme:light}
body{font-family:system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1.25rem;line-height:1.5}
h1{font-size:1.35rem;margin-bottom:.15rem}
table{width:100%;border-collapse:collapse;margin-top:1.5rem;font-size:.95rem}
th,td{text-align:left;padding:.5rem .35rem;border-bottom:1px solid rgba(128,128,128,.3)}
th:last-child,td:last-child,.num{text-align:right;font-variant-numeric:tabular-nums}
/*
 A description with no spaces in it, on a phone.

 A product reference, a serial number, an order id: one word, and a table
 column will not shrink below the longest unbroken token in it. An invoice
 line carrying a seventy-character reference made this document 856px wide on
 a 390px phone -- the document a customer was sent a link to, on the thing
 they were holding when the email arrived.

 overflow-wrap: anywhere rather than break-word, because only anywhere counts
 towards the column's intrinsic minimum. Scoped to the description and never
 the figures: on a money cell it breaks $1,250.00 across three lines, which
 is a worse thing to do to an invoice than making it scroll.
*/
td:not(.num){overflow-wrap:anywhere}
.muted{opacity:.7;font-size:.9rem}
.totals{margin-left:auto;margin-top:1rem;width:min(22rem,100%)}
.totals td{border:0;padding:.2rem .35rem}
.totals tr:last-child td{border-top:1px solid rgba(128,128,128,.4);font-weight:600;padding-top:.5rem}
.head{display:flex;justify-content:space-between;gap:1.5rem;flex-wrap:wrap;align-items:flex-start}
.pill{display:inline-block;padding:.15rem .55rem;border-radius:999px;font-size:.8rem;border:1px solid currentColor}
footer{margin-top:3rem;font-size:.85rem;opacity:.7}
.credit{margin-top:1.5rem;font-size:.8rem;opacity:.7}
.credit a{color:inherit}
h1,.accent{color:var(--accent,inherit)}
.logo{max-height:4rem;max-width:14rem;margin-bottom:.75rem}
.note{margin-top:1rem;white-space:pre-line}
.print{margin-top:2rem}
.print button{font:inherit;padding:.4rem .9rem;border-radius:.4rem;border:1px solid currentColor;background:none;color:inherit;cursor:pointer}
@media print{
  /* Ink on white, whatever the screen was doing. The palette comes from the
     shared customer theme, whose dark rules used to apply to paper as well —
     so an invoice printed from a dark browser came out as near-white text on
     near-black, or, with background graphics off as every browser ships
     them, as a sheet that looks blank. On the document this module exists
     to produce. */
  :root{color-scheme:light;--ink:#000;--muted:#3f3f46;--line:#bbb;--bg:#fff;--card:#fff}
  body{margin:0;max-width:none}
  .print{display:none}
}
`;

/**
 * Three documents that look like three documents.
 *
 * Not a business's own HTML template, as some invoicing tools allow — the
 * page a customer opens is same-origin with the application, so stored markup
 * is stored script (see templates.ts). What a business actually wants is a
 * letterhead that does not look like everybody else's, and three layouts we
 * wrote ourselves give that without handing anybody a text box that runs.
 *
 * Each is a stylesheet over the same markup, so every document says the same
 * things in the same order however it is dressed.
 */
export const LAYOUTS: Record<string, string> = {
  /** What it always was: rules, a plain head, totals to the right. */
  classic: "",

  /**
   * A band of colour across the top and air around everything.
   *
   * The look somebody means by "make it look modern": the number large, the
   * rules gone, the totals in a tinted block rather than a bordered table.
   */
  modern: `
body{max-width:48rem}
.head{padding:1.5rem 1.5rem 1.25rem;border-radius:.75rem;
  background:color-mix(in srgb,var(--accent,#334155) 12%,transparent);
  border-top:4px solid var(--accent,#334155)}
h1{font-size:2rem;letter-spacing:-.02em;margin-top:.25rem}
th{text-transform:uppercase;letter-spacing:.06em;font-size:.72rem;opacity:.65;
  border-bottom:2px solid var(--accent,#334155)}
td{border-bottom:1px solid rgba(128,128,128,.18)}
.totals{padding:.75rem 1rem;border-radius:.5rem;
  background:color-mix(in srgb,var(--accent,#334155) 8%,transparent)}
.totals tr:last-child td{border-top-color:var(--accent,#334155);font-size:1.05rem}
.pill{border:0;background:var(--accent,#334155);color:#fff}
`,

  /**
   * For an invoice with forty lines on it.
   *
   * A trade billing a month of visits prints three pages in the other two and
   * one in this. Nothing is removed — it is set smaller and tighter, because
   * the alternative businesses reach for is leaving detail off.
   */
  compact: `
body{max-width:44rem;margin:2rem auto;line-height:1.35;font-size:.9rem}
h1{font-size:1.1rem}
table{margin-top:1rem;font-size:.85rem}
th,td{padding:.28rem .3rem}
th{border-bottom:1px solid var(--accent,currentColor)}
td{border-bottom:1px solid rgba(128,128,128,.18)}
.totals{width:min(18rem,100%);margin-top:.6rem}
.logo{max-height:2.5rem;margin-bottom:.35rem}
footer{margin-top:1.5rem;font-size:.78rem}
`,
};

/**
 * The business's own document, or the plain one.
 *
 * Every field is escaped, and the colour is checked to be a hex colour before
 * it is written into a stylesheet — see the note in templates.ts for why a
 * template here is a set of fields and not a body of HTML.
 */
function branding(template: Template | null): {
  style: string;
  logo: string;
  header: string;
  footer: string;
} {
  if (!template) return { style: "", logo: "", header: "", footer: "" };
  const colour = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(
    template.accentColor ?? "",
  )
    ? template.accentColor
    : null;
  const paper = template.paperSize === "a4" ? "A4" : "letter";
  // A name we look up, never a stylesheet somebody sent us.
  const layout = LAYOUTS[template.layout ?? "classic"] ?? "";
  return {
    style: `${colour ? `:root{--accent:${colour}}` : ""}@page{size:${paper};margin:16mm}${layout}`,
    logo: template.logoPath
      ? `<img class="logo" src="/share/template/${esc(template.id)}/logo" alt="${esc(template.name)}">`
      : "",
    header: template.headerNote
      ? `<p class="note">${esc(template.headerNote)}</p>`
      : "",
    footer: template.footerNote
      ? `<p class="note">${esc(template.footerNote)}</p>`
      : "",
  };
}

interface DocumentLine {
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceCents: number;
  taxRateBp: number;
  /** Set when several invoices were merged into this one. */
  sourceNumber?: string | null;
}

/**
 * The status in the customer's words.
 *
 * The column stores the ledger's vocabulary — "open", "partial", "credited" —
 * and a bill wearing its database enum is a bill that looks unfinished. The
 * reader here is the person being billed, so the pill speaks to them.
 */
function statusWord(kind: "invoice" | "quote", status: string): string {
  const words: Record<string, string | undefined> =
    kind === "invoice"
      ? {
          draft: "Draft",
          open: "Unpaid",
          partial: "Part paid",
          paid: "Paid",
          // Settled by credit note: "Paid" would say money moved when none did.
          credited: "Credited",
          void: "Void",
        }
      : {
          /*
           * A quote the business has put a link to is waiting on the
           * customer, whether or not it was also emailed. "Draft" is the
           * business's word for not emailed yet, and told the customer the
           * price in front of them was unfinished. An invoice keeps the word:
           * a draft invoice has not been issued, and that is theirs to know.
           */
          draft: "Awaiting reply",
          sent: "Awaiting reply",
          accepted: "Accepted",
          declined: "Declined",
          expired: "Expired",
        };
  return words[status] ?? status;
}

/**
 * The document itself.
 *
 * Deliberately plain HTML with no script: this is opened by somebody outside
 * the business, often on a phone, sometimes through a mail client's own
 * browser. Anything that needs JavaScript to show a total is a total that
 * sometimes does not appear.
 */
function documentPage(args: {
  kind: "invoice" | "quote";
  number: string;
  status: string;
  issueDate: Date | string;
  dueDate: Date | string | null;
  currency: string;
  /**
   * How this business writes a number — `de-DE`, `en-CA`, `en-US`.
   *
   * Optional, and absent means the American way, which is what every
   * document did before the business's own country was asked for.
   */
  locale?: string;
  lines: DocumentLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  /**
   * Charged for paying late, and shown as its own line.
   *
   * It is inside `totalCents`, so without a line of its own the totals
   * jump from subtotal to total with the difference unexplained — the same
   * fault the unbanded-tax row below exists to prevent, and the one thing
   * a customer checking an invoice always queries. It was exactly that
   * until 2026-09-28.
   */
  lateFeeCents?: number;
  /** The unit prices in `lines` already contain the tax — UK/EU gross quoting. */
  pricesIncludeTax: boolean;
  paidCents: number;
  /** Settled by credit note rather than by money. */
  creditedCents: number;
  /** Given up for paying early: it settles the debt, and no money arrived. */
  earlyDiscountTakenCents: number;
  notes: string | null;
  paymentTerms: string | null;
  /** Pay by this date and pay this much less. Null when nothing is offered. */
  earlyPayment: {
    deadline: Date;
    savingCents: number;
    totalCents: number;
  } | null;
  bands: {
    name: string;
    rateBp: number;
    taxCents: number;
    named: boolean;
    /** EN 16931 category the band was frozen with — S for anything older. */
    categoryCode: string;
    /** The definition's own wording for why no tax is charged, if any. */
    reason: string | null;
  }[];
  business: {
    name: string;
    address: string | null;
    taxId: string | null;
    taxIdLabel: string | null;
    qstNumber?: string | null;
    countryCode?: string | null;
  };
  /**
   * Whose name is at the very foot. Defaults to ours so a caller that never
   * asked still shows the branding — absence of an answer is not removal.
   */
  credit?: Credit | null;
  customer: string | null;
  /** The customer's company and its address, when the CRM holds them. */
  buyer?: { company: string | null; address: string | null } | null;
  template: Template | null;
}): string {
  const brand = branding(args.template);
  const noun = args.kind === "invoice" ? "Invoice" : "Quote";
  /*
   * Said in the column headings rather than in a footnote.
   *
   * A gross-quoted document shows £120 on the line and £100 under Subtotal,
   * and without a word saying why, the two look like a mistake. The customer
   * reads the line first, so the line is where the sentence belongs.
   */
  const inc = args.pricesIncludeTax ? " (inc. tax)" : "";
  /**
   * What is still owed, asked rather than worked out.
   *
   * This line used to subtract the payments and the credits from the total and
   * call the answer a debt, which is wrong twice over on a page a customer
   * reads. A **void** invoice still showed a balance — with the pill above it
   * saying "Void" — and offered them a discount for settling it today. And an
   * invoice settled in full under its own early-payment terms showed the
   * saving as "Still due", because the saving is not a payment and nothing
   * here took it off. `invoiceState` is the one place that knows both, and it
   * is what the portal, the account page and the chase job already ask.
   */
  const due =
    args.kind === "invoice"
      ? invoiceState(
          {
            status: args.status,
            totalCents: args.totalCents,
            earlyDiscountTakenCents: args.earlyDiscountTakenCents,
            dueDate: args.dueDate,
          },
          args.paidCents,
          args.creditedCents,
        ).balanceDue
      : args.totalCents - args.paidCents - args.creditedCents;

  const lineRow = (l: DocumentLine) => `<tr>
      <td>${esc(l.description)}</td>
      <td class="num">${quantity(l.quantityMilli)}${l.unit && l.unit !== "piece" ? ` ${esc(l.unit)}` : ""}</td>
      <td class="num">${money(l.unitPriceCents, args.currency, args.locale)}</td>
      <td class="num">${money(lineAmountCents(l.quantityMilli, l.unitPriceCents), args.currency, args.locale)}</td>
    </tr>`;

  const net = (l: DocumentLine) =>
    lineAmountCents(l.quantityMilli, l.unitPriceCents);

  /**
   * Merged invoices read as the several jobs they were.
   *
   * A customer who received five drafts' worth of work as one document should
   * still be able to see which visit each line belongs to and what each came
   * to — otherwise the merge has saved us an envelope and cost them the only
   * way they had to check it.
   *
   * Only when there is something to group by: an ordinary invoice has no
   * source numbers and gets the plain list it always had.
   */
  const grouped = args.lines.some((l) => l.sourceNumber);
  let rows: string;
  if (grouped) {
    const order: string[] = [];
    const bySource = new Map<string, DocumentLine[]>();
    for (const line of args.lines) {
      const key = line.sourceNumber ?? "";
      if (!bySource.has(key)) {
        bySource.set(key, []);
        order.push(key);
      }
      bySource.get(key)?.push(line);
    }
    rows = order
      .map((key) => {
        const own = bySource.get(key) ?? [];
        const subtotal = own.reduce((sum, l) => sum + net(l), 0);
        const heading = key
          ? `<tr><td colspan="4"><strong>${esc(key)}</strong></td></tr>`
          : "";
        const tail = key
          ? `<tr><td colspan="3" class="num">${esc(key)} subtotal</td><td class="num">${money(subtotal, args.currency, args.locale)}</td></tr>`
          : "";
        return heading + own.map(lineRow).join("") + tail;
      })
      .join("");
  } else {
    rows = args.lines.map(lineRow).join("");
  }

  /**
   * Bands that charged nothing and were never named are not shown.
   *
   * A genuinely zero-rated band has a name a business chose — "Zero-rated",
   * "Reverse charge" — and belongs on the document, because it tells the
   * customer why no tax was added. An untyped 0% line has the placeholder
   * name this code invented, and printing "No tax $0.00" on an invoice is
   * noise nobody asked for.
   */
  const shown = args.bands.filter((b) => b.taxCents !== 0 || b.named);
  const bandRows = shown
    .map(
      (b) =>
        `<tr><td>${esc(b.name)}</td><td class="num">${money(b.taxCents, args.currency, args.locale)}</td></tr>`,
    )
    .join("");

  /**
   * Tax that was charged but has no band behind it.
   *
   * Documents raised before the breakdown existed have a tax figure and no
   * bands, and without this the totals jumped from subtotal to total with the
   * difference unexplained — which is the one thing a customer checking an
   * invoice will always query.
   */
  /** Charged for being paid late. Inside the total, so it has to be shown. */
  const lateFee =
    (args.lateFeeCents ?? 0) > 0
      ? `<tr><td>Late payment fee</td><td class="num">${money(args.lateFeeCents ?? 0, args.currency, args.locale)}</td></tr>`
      : "";

  const unbanded =
    args.taxCents !== 0 && shown.reduce((sum, b) => sum + b.taxCents, 0) === 0
      ? `<tr><td>Tax</td><td class="num">${money(args.taxCents, args.currency, args.locale)}</td></tr>`
      : "";

  /**
   * The legends the VAT Directive puts on the document itself.
   *
   * Article 226 makes some of them words, not figures: a reverse-charge
   * invoice must carry the mention "Reverse charge" (226(11a)), and an exempt
   * or zero-charged supply a reference to why (226(11)). The customer reads
   * this page — for many of them it *is* the invoice — so the wording goes
   * here, not only into the structured XML. The definition's own description
   * wins; the fallbacks match the e-invoice's, except reverse charge, which
   * spells out who accounts for the VAT because a person is reading it.
   */
  const legends = [
    ...new Set(
      args.bands
        .filter((b) => ["AE", "E", "G", "O"].includes(b.categoryCode))
        .map((b) =>
          b.categoryCode === "AE" && !b.reason
            ? "Reverse charge — customer to account for VAT."
            : (b.reason ?? exemptionReasonFor(b.categoryCode, null) ?? ""),
        )
        .filter(Boolean),
    ),
  ]
    .map((legend) => `<p class="muted">${esc(legend)}</p>`)
    .join("\n");

  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${noun} ${esc(args.number)}</title><style>${STYLE}${brand.style}</style></head><body>
<div class="head">
  <div>
    ${brand.logo}
    <h1>${noun} ${esc(args.number)}</h1>
    <p class="muted">Issued ${day(args.issueDate, args.locale)}${
      args.kind === "invoice" && args.dueDate
        ? ` · due ${day(args.dueDate, args.locale)}`
        : ""
    }</p>
    ${args.customer ? `<p class="muted">For ${esc(args.customer)}${buyerLines(args.buyer)}</p>` : ""}
  </div>
  <div><span class="pill">${esc(statusWord(args.kind, args.status))}</span></div>
</div>

${brand.header}

<table>
  <thead><tr><th>Description</th><th>Qty</th><th>Unit price${inc}</th><th>Amount${inc}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>

<table class="totals">
  <tr><td>Subtotal</td><td class="num">${money(args.subtotalCents, args.currency, args.locale)}</td></tr>
  ${
    args.discountCents > 0
      ? `<tr><td>Discount</td><td class="num">−${money(args.discountCents, args.currency, args.locale)}</td></tr>`
      : ""
  }
  ${bandRows}${unbanded}${lateFee}
  <tr><td>Total</td><td class="num">${money(args.totalCents, args.currency, args.locale)}</td></tr>
  ${
    args.kind === "invoice" && args.paidCents > 0
      ? `<tr><td>Paid</td><td class="num">−${money(args.paidCents, args.currency, args.locale)}</td></tr>`
      : ""
  }
  ${
    /* Named for what it is: a credit is not a payment, and a page that
       lumped them together would tell the customer money moved when the
       business gave the debt up instead. */
    args.kind === "invoice" && args.creditedCents > 0
      ? `<tr><td>Credited</td><td class="num">−${money(args.creditedCents, args.currency, args.locale)}</td></tr>`
      : ""
  }
  ${
    args.kind === "invoice" && args.paidCents + args.creditedCents > 0
      ? `<tr><td>${due > 0 ? "Still due" : "Settled"}</td><td class="num">${money(Math.max(0, due), args.currency, args.locale)}</td></tr>`
      : ""
  }
</table>

${
  /**
   * The offer, in the two numbers somebody deciding whether to pay today
   * actually needs: the saving, and the date it stops.
   *
   * Under the totals rather than beside them, because it is not part of what
   * is owed — it is a thing that could still happen to what is owed.
   */
  args.kind === "invoice" &&
  args.earlyPayment &&
  args.paidCents === 0 &&
  due > 0
    ? `<p class="muted">Pay by ${day(args.earlyPayment.deadline, args.locale)} and take ${money(args.earlyPayment.savingCents, args.currency, args.locale)} off — ${money(args.earlyPayment.totalCents, args.currency, args.locale)} settles it in full.</p>`
    : ""
}

${legends}
${args.paymentTerms ? `<p class="muted">${esc(args.paymentTerms)}</p>` : ""}
${args.notes ? `<p>${esc(args.notes)}</p>` : ""}
${brand.footer}

<!--
  Saving it as a PDF.

  The browser's own print dialogue, rather than a PDF generator on the server:
  every browser has one, it produces a better-looking document than a headless
  renderer we would have to ship and keep patched, and the page still reads
  perfectly with the button gone — which is what happens with no JavaScript,
  and in the printed copy itself.
-->
<div class="print">
  <button type="button" onclick="window.print()">Save as PDF</button>
</div>

<footer>
  <strong>${esc(args.business.name)}</strong>
  ${args.business.address ? `<br>${esc(args.business.address)}` : ""}
  ${registrationNumbers(args.business)
    .map((n) => `<br>${esc(n.label)}: ${esc(n.value)}`)
    .join("")}
</footer>
${creditFooter(args.credit === undefined ? SENTRELLO_CREDIT : args.credit)}
</body></html>`;
}

/**
 * Whether the request carries a session of somebody who works at this
 * business. No cookie is no question asked, which is nearly every open. A
 * session that cannot be read is a customer's open, and counted.
 */
async function openedByStaff(headers: Headers, orgId: string) {
  if (!headers.get("cookie")) return false;
  try {
    const session = await auth.api.getSession({ headers });
    if (!session) return false;
    const [member] = await db
      .select({ id: schema.member.id })
      .from(schema.member)
      .where(
        and(
          eq(schema.member.userId, session.user.id),
          eq(schema.member.organizationId, orgId),
        ),
      )
      .limit(1);
    return Boolean(member);
  } catch {
    return false;
  }
}

export function registerShare(ctx: ModuleContext) {
  for (const kind of ["invoice", "quote"] as const) {
    const table = kind === "invoice" ? schema.invoices : schema.quotes;
    const lineTable =
      kind === "invoice" ? schema.invoiceLines : schema.quoteLines;
    const lineKey =
      kind === "invoice"
        ? schema.invoiceLines.invoiceId
        : schema.quoteLines.quoteId;

    ctx.app.get(`/share/${kind}/:token`, async (c: RouteContext) => {
      const token = c.req.param("token") ?? "";

      /**
       * The token is the whole credential, so guessing is rate limited by
       * address. A wrong token answers 404 rather than 403: telling somebody a
       * token is real but not for them is telling them something.
       */
      const limited = rateLimit(`share:${callerKey(c)}`, 60, 60_000);
      if (!limited.allowed) return c.text("Too many requests", 429);
      /*
       * A page rather than Hono's blank 404, for the reason `deadLinkPage`
       * records: this is a link somebody was sent, and an email breaks a long
       * one when it wraps it. The same page for a short token and a wrong one
       * on purpose — telling a guesser which of the two they managed is
       * telling them something.
       */
      if (token.length < 32) return c.html(deadLinkPage(), 404);

      const [row] = await db
        .select()
        .from(table)
        .where(
          and(
            eq(table.shareToken, token),
            eq(table.published, true),
            // In the bin is taken back, as the portal already treats it.
            // Found 10 October 2026.
            isNull(table.deletedAt),
          ),
        )
        .limit(1);
      if (!row) return c.html(deadLinkPage(), 404);

      /**
       * The read receipt.
       *
       * Counted on every open, but `first_viewed_at` is written once — the
       * question a business asks is "did they ever see it", and overwriting it
       * with the most recent open loses the only answer that matters.
       *
       * Written before the page is rendered rather than after, so a slow
       * render or a closed tab still records that they opened it.
       */
      /*
       * The business's own look is not the customer's. Somebody signed in
       * here who pressed "Copy a link" and opened it to check made the
       * invoice read "Opened 1 time", and the question that figure answers
       * on a chasing call is whether the customer saw it.
       */
      if (!(await openedByStaff(c.req.raw.headers, row.organizationId))) {
        await db
          .update(table)
          .set({
            firstViewedAt: row.firstViewedAt ?? new Date(),
            lastViewedAt: new Date(),
            viewCount: sql`${table.viewCount} + 1`,
          })
          .where(eq(table.id, row.id));
      }

      const [lines, bands, business] = await Promise.all([
        db
          .select()
          .from(lineTable)
          .where(eq(lineKey, row.id))
          .orderBy(asc(lineTable.sortOrder)),
        db
          .select()
          .from(schema.documentTaxes)
          .where(
            and(
              eq(schema.documentTaxes.documentType, kind),
              eq(schema.documentTaxes.documentId, row.id),
            ),
          ),
        businessIdentity(row.organizationId),
      ]);

      /**
       * The wording behind an exempt or reverse-charge band, from the
       * definition it was frozen from. One query for however many bands.
       */
      const reasonIds = [
        ...new Set(
          bands
            .map((b) => b.taxDefinitionId)
            .filter((id): id is string => id !== null),
        ),
      ];
      const reasons = new Map(
        reasonIds.length
          ? (
              await db
                .select({
                  id: schema.taxDefinitions.id,
                  description: schema.taxDefinitions.description,
                })
                .from(schema.taxDefinitions)
                .where(
                  and(
                    eq(
                      schema.taxDefinitions.organizationId,
                      row.organizationId,
                    ),
                    inArray(schema.taxDefinitions.id, reasonIds),
                  ),
                )
            ).map((d) => [d.id, d.description])
          : [],
      );

      let paidCents = 0;
      let creditedCents = 0;
      let customer: string | null = null;
      if (kind === "invoice") {
        const payments = await db
          .select({ amountCents: schema.payments.amountCents })
          .from(schema.payments)
          .where(eq(schema.payments.invoiceId, row.id));
        paidCents = payments.reduce((sum, p) => sum + p.amountCents, 0);
        creditedCents =
          (await creditedAgainst(row.organizationId, [row.id])).get(row.id) ??
          0;
      }
      const buyer = await buyerFor(row.organizationId, row.contactId);
      customer = buyer?.name ?? null;

      const invoiceRow = row as typeof schema.invoices.$inferSelect;
      /**
       * Only while it can still be taken, and only on an invoice.
       *
       * A closed window shown on the page is an offer the customer will try to
       * take and be refused, which is worse than never having said so.
       */
      const terms =
        kind === "invoice"
          ? earlyPaymentTerms(
              {
                type: invoiceRow.earlyDiscountType,
                value: invoiceRow.earlyDiscountValue,
                days: invoiceRow.earlyDiscountDays,
                issueDate: new Date(invoiceRow.issueDate),
                totalCents: invoiceRow.totalCents,
              },
              new Date(),
              // The business's day, not the reader's: a customer opening this
              // in Tokyo is not a day later than the business that sent it.
              await timezoneFor(row.organizationId),
            )
          : null;

      return c.html(
        documentPage({
          kind,
          earlyPayment:
            terms?.open && terms.deadline && terms.savingCents > 0
              ? {
                  deadline: terms.deadline,
                  savingCents: terms.savingCents,
                  totalCents: terms.discountedTotalCents,
                }
              : null,
          number: row.number,
          status: row.status,
          issueDate: row.issueDate,
          dueDate: kind === "invoice" ? invoiceRow.dueDate : null,
          currency: row.currency,
          // The seller's own way of writing a number, from the country on
          // their settings screen. `en-US` when they have not said.
          locale: moneyLocale(business.countryCode),
          lines: lines.map((l) => ({
            description: l.description,
            quantityMilli: l.quantityMilli,
            unit: l.unit,
            unitPriceCents: l.unitPriceCents,
            taxRateBp: l.taxRateBp,
            sourceNumber:
              "sourceNumber" in l
                ? (l as { sourceNumber: string | null }).sourceNumber
                : null,
          })),
          subtotalCents: row.subtotalCents,
          discountCents: row.discountCents,
          taxCents: row.taxCents,
          totalCents: row.totalCents,
          lateFeeCents: kind === "invoice" ? (invoiceRow.lateFeeCents ?? 0) : 0,
          pricesIncludeTax: row.pricesIncludeTax,
          paidCents,
          creditedCents,
          earlyDiscountTakenCents:
            kind === "invoice" ? invoiceRow.earlyDiscountTakenCents : 0,
          notes: row.notes,
          paymentTerms: kind === "invoice" ? invoiceRow.paymentTerms : null,
          // Federal tax first, whenever the document was saved.
          bands: (await bandsAsPrinted(row.organizationId, bands)).map((b) => ({
            name: b.name,
            rateBp: b.rateBp,
            taxCents: b.taxCents,
            // Named by the business, rather than the placeholder this code
            // makes up for a bare rate typed onto a line.
            named: b.taxDefinitionId !== null,
            categoryCode: b.categoryCode,
            reason: b.taxDefinitionId
              ? (reasons.get(b.taxDefinitionId) ?? null)
              : null,
          })),
          business: {
            name: business.name,
            // The identity helper leaves these undefined when unset; the page
            // draws a footer either way, so they are normalised here rather
            // than checked in three places in the markup.
            address: business.address ?? null,
            taxId: business.taxId ?? null,
            taxIdLabel: business.taxIdLabel ?? null,
            qstNumber: business.qstNumber ?? null,
            countryCode: business.countryCode ?? null,
          },
          customer,
          buyer,
          credit: await creditFor(row.organizationId),
          template: await templateFor(
            row.organizationId,
            (row as { templateId?: string | null }).templateId ?? null,
          ),
        }),
      );
    });
  }
}
