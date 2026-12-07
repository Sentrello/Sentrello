import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq, lt, schema } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { bpToPpm, percentFromPpm } from "@sentrello/db/money";
import { nextSequenceNumber } from "@sentrello/db/numbering";
import { businessIdentity, moneyLocale } from "@sentrello/db/portal";
import { asChoice, asWholeNumberOrNothing } from "@sentrello/db/request-values";
import { canadianComponents, splitCharge } from "@sentrello/db/tax-places";
import { asText } from "@sentrello/db/text-columns";
import { partsIn, timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { registrationNumbers } from "@sentrello/module-sdk/money-locale";
import { renderSVG } from "uqr";
import { reliefFor } from "./adjustments";
import { deliver, receiptPrinterFor } from "./printers";
import {
  adjustments,
  receiptIssues,
  receipts,
  ticketLineModifiers,
  tickets,
} from "./schema";
import { type Place, shop } from "./shop-api";

/**
 * The receipt.
 *
 * A till that cannot give somebody a receipt is not a till — and in three of
 * the four markets this product sells into, what a receipt carries is
 * prescribed rather than conventional. What follows was checked against the
 * rules themselves, not against what other tills happen to print:
 *
 * - **The United Kingdom.** A VAT-registered retailer must issue a VAT invoice
 *   when a customer asks for one, and for a supply of £250 or less it may be
 *   the simplified one: regulation 16A of the VAT Regulations 1995 requires the
 *   supplier's name, address and VAT registration number, the time of supply,
 *   a description sufficient to identify what was sold, the total payable
 *   including VAT, and for each rate the gross amount and the rate itself.
 *   Nothing obliges a simplified invoice to state the VAT in money; we state it
 *   anyway, because a business buying a coffee needs the figure and nothing
 *   forbids it.
 * - **Canada.** Two separate obligations. Section 223(1) of the Excise Tax Act
 *   makes a registrant indicate the tax to the customer — either the
 *   consideration and the tax shown in a way that clearly states the tax, or
 *   that the price includes it at a stated rate. And the Input Tax Credit
 *   Information Regulations prescribe what the customer's own copy must carry
 *   if they are to claim the tax back: under $100 the supplier's name, the date
 *   and the total; from $100 the GST/HST registration number and the tax as
 *   well; from $500 the buyer's name, a description of what was supplied and
 *   the terms of payment. (Those thresholds were $30 and $150 until April 2021.)
 * - **The European Union.** Article 226 of the VAT Directive lists a full
 *   invoice's contents; Article 226b lets a simplified one carry only the date,
 *   the supplier's identification, what was supplied, the VAT payable or the
 *   information to calculate it, and — for a document amending another — a
 *   specific and unambiguous reference to it. Article 226(2) is the one that
 *   shapes this table: **a sequential number, based on one or more series,
 *   which uniquely identifies the invoice.** A per-terminal ticket number is
 *   deliberately allowed to skip, so it cannot be that number, and a receipt
 *   gets its own.
 * - **The United States.** No federal rule about what a receipt says; the
 *   states that speak at all require the sales tax to be stated separately from
 *   the price, which is how a net-priced shop prints anyway. The one federal
 *   rule is a prohibition: FACTA (15 U.S.C. § 1681c(g)) forbids printing more
 *   than the last five digits of a card number, or its expiry, on a receipt
 *   given at the point of sale. This till stores no card number at all, which
 *   is the only way to be certain of complying with it.
 *
 * **What this deliberately does not do** is satisfy the fiscalisation regimes:
 * Germany's TSE signature, France's certified software, Italy's transmission
 * to the Agenzia delle Entrate, Portugal's ATCUD, and Quebec's WEB-SRM, which
 * has covered every restaurant, bar and café in the province since May 2025.
 * Those want certified hardware or a live link to a tax authority, not a better
 * document. A shop in one of them cannot use this till lawfully, and saying so
 * is more use than a receipt that looks compliant and is not.
 */

/** ISO codes where a VAT receipt is a VAT receipt. */
const EU = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
]);

export interface TaxComponent {
  label: string;
  ratePpm: number;
}

/**
 * What the one rate a Canadian shop configures is actually made of.
 *
 * The shop holds one combined rate per province — British Columbia 12%,
 * Quebec 14.975% — because that is what is charged, and charging it in one
 * step is the only way the arithmetic lands on the cent. A customer expects
 * two lines: GST and the province's own tax beside it. The table is Core's,
 * `CANADA` in `@sentrello/db/tax-places`, because the books split the same
 * sale onto the same taxes' own accounts, and a receipt and a ledger that
 * divided one charge differently would be two different documents.
 */
/** What this market calls the tax when it is one line. */
export function taxLabelFor(country: string | null | undefined): string {
  const code = (country ?? "").toUpperCase();
  if (code === "US") return "Sales Tax";
  if (code === "CA") return "GST/HST";
  if (code === "GB" || EU.has(code)) return "VAT";
  return "Tax";
}

/**
 * The lines one combined rate is shown as.
 *
 * A province whose components add up to the rate being charged is split. One
 * whose components do not — a rate typed wrongly, or a province that has moved
 * its own tax since this table was written — is printed as a single line at the
 * rate actually charged. **Never print a component rate that was not charged**:
 * a receipt saying "PST 7%" when 6% was taken is worse than one saying "GST/HST
 * 11%", because only the first is a claim about money that is untrue.
 */
export function taxComponentsFor(
  place: Place,
  ratePpm: number,
): TaxComponent[] {
  if ((place.country ?? "").toUpperCase() === "CA") {
    const province = canadianComponents(place.region, ratePpm);
    if (province) return province;
  }
  return [{ label: taxLabelFor(place.country), ratePpm }];
}

/**
 * One rate's tax, divided into the taxes it is made of, as the books divide it.
 *
 * Through the ledger's own `splitCharge`, not the Shop's discount `spread`:
 * `spread` caps at the sum of its weights, and here the weights are rates in
 * millionths, so a receipt's tax stopped at the rate's own figure in cents.
 * VAT of £2,400 on a £12,000 sale printed as £2,000.00, and GST and QST on a
 * Montreal sale over about $10,000 printed $1,497.50 between them, beside a
 * total and a ledger that both said otherwise.
 */
export function taxSplitFor(
  place: Place,
  ratePpm: number,
  taxCents: number,
): { part: TaxComponent; cents: number }[] {
  const parts = taxComponentsFor(place, ratePpm);
  return splitCharge(
    taxCents,
    parts.map((p) => ({
      taxDefinitionId: "",
      name: p.label,
      ratePpm: p.ratePpm,
    })),
  ).map((share, i) => ({
    part: parts[i] as TaxComponent,
    cents: share.cents,
  }));
}

export interface ReceiptLine {
  name: string;
  quantity: number;
  unitPriceCents: number;
  netCents: number;
  taxCents: number;
  grossCents: number;
  taxRatePpm: number;
  modifiers: { name: string; priceCents: number }[];
  /** "no onions" — what somebody asked for that costs nothing. */
  note?: string | null;
}

export interface ReceiptTaxLine {
  label: string;
  ratePpm: number;
  /** What the tax was charged on, after any discount. */
  netCents: number;
  taxCents: number;
}

export interface ReceiptPayment {
  method: string;
  amountCents: number;
}

export interface ReceiptDocument {
  number: string;
  /** sale | refund */
  kind: string;
  issuedAt: string;
  seller: {
    name: string;
    address: string | null;
    taxId: string | null;
    taxIdLabel: string | null;
    /** Absent on a receipt issued before the QST number was asked for. */
    qstNumber?: string | null;
    country: string | null;
    region: string | null;
  };
  sale: {
    ticketNumber: string;
    orderNumber: string | null;
    terminalId: string | null;
    servedBy: string | null;
    at: string;
  };
  currency: string;
  lines: ReceiptLine[];
  /**
   * Whether the till's prices already contain the tax. Absent on a receipt
   * issued before it was recorded, which is read as a tax-exclusive till.
   */
  pricesIncludeTax?: boolean;
  subtotalCents: number;
  discountCents: number;
  /**
   * A mandatory charge, in the words it was disclosed with at the time.
   * Net of its tax, which is counted in the tax lines with the goods'.
   */
  serviceCharge: {
    note: string | null;
    cents: number;
    taxCents: number;
  } | null;
  compCents: number;
  taxes: ReceiptTaxLine[];
  taxCents: number;
  totalCents: number;
  dueCents: number;
  roundingCents: number;
  paidCents: number;
  payments: ReceiptPayment[];
  /**
   * A rehearsal, printed as one.
   *
   * A piece of paper that looks exactly like a receipt is a claim that money
   * changed hands, and practice paper in a customer's hand or an expense claim
   * is exactly as much of a problem as a reprint is. Same remedy: say it at the
   * top, in the place the eye lands.
   */
  rehearsal: boolean;
  /** The sale a refund reverses, named so the pair can never be mistaken. */
  reverses: { number: string; at: string } | null;
  /** Where the customer can read it again without an email being typed. */
  url: string | null;
  /**
   * What this market wants on a receipt and this business has not set.
   *
   * On the document rather than in a log, because the person who can fix it is
   * the one looking at the till, and a receipt that quietly omits a VAT number
   * is not a valid VAT invoice however good it looks.
   */
  warnings: string[];
  /**
   * Where the business is, frozen with the document, so its times print as
   * the clock on the wall said. Absent on receipts issued before this was
   * kept; those print in UTC and say so.
   */
  zone?: string | null;
}

/**
 * An unguessable name a customer can carry away.
 *
 * Twenty-four bytes, the same minting an order's own link uses, because it is
 * the same bargain: the address is the whole credential and it opens exactly
 * one document.
 */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** What this market insists on, checked against what the business has said. */
function warningsFor(
  place: Place,
  seller: { address: string | null; taxId: string | null },
  totalCents: number,
  hasTax: boolean,
): string[] {
  const country = (place.country ?? "").toUpperCase();
  const said: string[] = [];

  if (!country) {
    said.push(
      "this shop has not said where it is, so nothing here can be checked against a market's rules",
    );
    return said;
  }

  if (country === "GB" || EU.has(country)) {
    if (!seller.address) {
      said.push("a VAT receipt must carry the seller's address");
    }
    if (!seller.taxId) {
      said.push(
        "a VAT receipt must carry the seller's VAT registration number",
      );
    }
  }

  if (country === "CA" && !seller.taxId && totalCents >= 10_000) {
    said.push(
      "from $100 a receipt must carry the supplier's GST/HST registration number, or the customer cannot claim the tax",
    );
  }

  if (country === "CA" && !hasTax) {
    said.push(
      "no tax was charged, so this receipt says nothing about GST/HST — check the shop's tax rates",
    );
  }

  return said;
}

/**
 * The document, assembled once and frozen.
 *
 * Built from Shop's order, because a counter sale *is* a Shop order: the lines,
 * the prices and the rate each was taxed at are all there, snapshotted at the
 * moment of sale. What the till adds is what only it knows — what was taken off
 * at the counter, how the money arrived, and what the coins could not express.
 */
export async function buildReceipt(
  orgId: string,
  ticket: typeof tickets.$inferSelect,
  input: {
    number: string;
    kind: "sale" | "refund";
    issuedAt: Date;
    token: string;
    reverses?: { number: string; at: string } | null;
  },
): Promise<ReceiptDocument> {
  const api = shop();
  const [order, place, settings, seller, relief, chosen, zone] =
    await Promise.all([
      ticket.orderId ? api.orderWithLines(orgId, ticket.orderId) : null,
      api.shopPlace(orgId),
      api.settingsFor(orgId),
      businessIdentity(orgId),
      reliefFor(orgId, ticket.id),
      db
        .select()
        .from(ticketLineModifiers)
        .where(
          and(
            eq(ticketLineModifiers.organizationId, orgId),
            eq(ticketLineModifiers.ticketId, ticket.id),
          ),
        ),
      timezoneFor(orgId),
    ]);

  const servedBy = ticket.serverId
    ? ((
        await db
          .select({ name: schema.user.name })
          .from(schema.user)
          .where(eq(schema.user.id, ticket.serverId))
          .limit(1)
      )[0]?.name ?? null)
    : null;

  /*
   * Where the sale was made, which is where its tax was charged.
   *
   * This read where the shop is now, so a Quebec sale's refund issued after
   * the location moved to BC printed one "GST/HST 14.975%" line, and a BC sale
   * reprinted under Manitoba — the same 12% — was labelled GST and RST. The
   * order recorded its place when it was taxed; the books split by it.
   */
  const salePlace = order?.order.taxCountry
    ? {
        ...place,
        country: order.order.taxCountry,
        region: order.order.taxRegion ?? null,
      }
    : place;

  const raw = order?.lines ?? [];
  const lines: ReceiptLine[] = raw.map((line) => {
    const ratePpm = line.taxRatePpm ?? bpToPpm(line.taxRateBp);
    const amount = line.quantity * line.unitPriceCents;
    // Which way round the shop quotes decides what that amount already
    // contains. Getting it backwards does not move a total by a rounding
    // error — it moves it by the tax rate.
    const netCents = settings.pricesIncludeTax
      ? amount - line.taxCents
      : amount;
    return {
      name: line.name,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      netCents,
      taxCents: line.taxCents,
      grossCents: netCents + line.taxCents,
      taxRatePpm: ratePpm,
      modifiers: chosen
        .filter((m) => m.lineId === line.id && m.modifierId !== null)
        .map((m) => ({ name: m.name, priceCents: m.priceCents })),
      note:
        chosen.find((m) => m.lineId === line.id && m.modifierId === null)
          ?.name ?? null,
    };
  });

  /*
   * One group per rate, which is what a tax line is.
   *
   * A counter menu is usually one rate throughout; a menu with hot food at one
   * rate and a cold bottle at another is two, and a receipt that added them
   * together would be a VAT invoice nobody could use.
   */
  const groups = new Map<number, { netCents: number; taxCents: number }>();
  for (const line of lines) {
    const found = groups.get(line.taxRatePpm) ?? { netCents: 0, taxCents: 0 };
    found.netCents += line.netCents;
    found.taxCents += line.taxCents;
    groups.set(line.taxRatePpm, found);
  }

  /*
   * A discount takes its share of the tax with it.
   *
   * The ledger already knows this — the discount entry debits Tax Payable for
   * exactly `discountTaxCents` — so the receipt shows the tax that was
   * actually accounted for rather than the tax on a price nobody paid. The
   * shares are spread by Shop's own arithmetic, the same function that spreads
   * a discount across lines, so the presentation and the posting cannot arrive
   * at different cents.
   */
  const keys = [...groups.keys()];
  const discountTaxCents = ticket.discountTaxCents ?? 0;
  /*
   * Every discount, net of tax: the till's own and the Shop's automatic one.
   *
   * The automatic one was left out, so a receipt printed the goods, the tax on
   * the discounted price and a total, and the three did not add up. The till's
   * was shown with its tax inside, against a subtotal and tax shown without:
   * 9.99 − 3.00 + 0.88 is not 8.19. Net of tax, subtotal less discount plus tax
   * is the total, which is what a receipt is for.
   */
  const discountCents =
    relief.discountCents - discountTaxCents + (order?.order.discountCents ?? 0);
  const taxShares = api.spread(
    discountTaxCents,
    keys.map((k) => groups.get(k)?.taxCents ?? 0),
  );
  const netShares = api.spread(
    discountCents,
    keys.map((k) => groups.get(k)?.netCents ?? 0),
  );

  /*
   * A service charge carries its tax in the order's total, not on a line, so
   * what the lines do not account for is its tax. It joins the largest rate,
   * which is where the books put it, and no discount is taken off it.
   */
  const chargeCents = order?.order.serviceChargeCents ?? 0;
  const chargeTaxCents =
    chargeCents > 0
      ? (order?.order.taxCents ?? 0) - raw.reduce((n, l) => n + l.taxCents, 0)
      : 0;
  const largest = keys.reduce<number | undefined>(
    (best, k) =>
      best === undefined ||
      (groups.get(k)?.taxCents ?? 0) > (groups.get(best)?.taxCents ?? 0)
        ? k
        : best,
    undefined,
  );

  const taxes: ReceiptTaxLine[] = [];
  keys.forEach((ratePpm, i) => {
    const group = groups.get(ratePpm);
    if (!group) return;
    const charged = ratePpm === largest;
    const netCents =
      group.netCents - (netShares[i] ?? 0) + (charged ? chargeCents : 0);
    const taxCents =
      group.taxCents - (taxShares[i] ?? 0) + (charged ? chargeTaxCents : 0);
    for (const { part, cents } of taxSplitFor(salePlace, ratePpm, taxCents)) {
      taxes.push({
        label: part.label,
        ratePpm: part.ratePpm,
        netCents,
        taxCents: cents,
      });
    }
  });

  const subtotalCents = lines.reduce((n, l) => n + l.netCents, 0);
  const taxCents = taxes.reduce((n, t) => n + t.taxCents, 0);
  const totalCents = (order?.order.totalCents ?? 0) - relief.discountCents;
  const compCents = relief.compCents;
  const dueCents = totalCents - compCents;
  const roundingCents = ticket.roundingCents ?? 0;

  const payments: ReceiptPayment[] = [];
  const cash = ticket.cashCents ?? 0;
  const card = ticket.cardCents ?? 0;
  if (cash > 0) payments.push({ method: "cash", amountCents: cash });
  if (card > 0) payments.push({ method: "card", amountCents: card });
  if (payments.length === 0 && ticket.paidCents) {
    // A sale tendered before the till knew how to split one. Its method is the
    // whole of it, which is what it was.
    payments.push({
      method: ticket.tenderMethod ?? "cash",
      amountCents: ticket.paidCents,
    });
  }

  const base = configuredBaseUrl();
  const document: ReceiptDocument = {
    number: input.number,
    kind: input.kind,
    issuedAt: input.issuedAt.toISOString(),
    seller: {
      name: seller.name,
      address: seller.address ?? null,
      taxId: seller.taxId ?? null,
      taxIdLabel: seller.taxIdLabel ?? null,
      qstNumber: seller.qstNumber ?? null,
      country: salePlace.country,
      region: salePlace.region,
    },
    rehearsal: ticket.sandbox,
    sale: {
      ticketNumber: ticket.number,
      orderNumber: order?.order.number ?? null,
      terminalId: ticket.terminalId,
      servedBy,
      at: (ticket.closedAt ?? ticket.openedAt).toISOString(),
    },
    currency: order?.order.currency ?? settings.currency,
    lines,
    pricesIncludeTax: settings.pricesIncludeTax,
    subtotalCents,
    discountCents,
    serviceCharge:
      chargeCents > 0
        ? {
            note: order?.order.serviceChargeNote ?? null,
            cents: chargeCents,
            taxCents: chargeTaxCents,
          }
        : null,
    compCents,
    taxes,
    taxCents,
    totalCents,
    dueCents,
    roundingCents,
    paidCents: dueCents + roundingCents,
    payments,
    reverses: input.reverses ?? null,
    url: base ? `${base}/api/pos/r/${input.token}` : null,
    warnings: warningsFor(
      place,
      { address: seller.address ?? null, taxId: seller.taxId ?? null },
      totalCents,
      taxCents > 0,
    ),
    zone,
  };

  if (input.kind === "refund") return negate(document);
  return document;
}

/**
 * A refund receipt is the sale, the other way up.
 *
 * Every figure negative and the original named at the top, which is what a
 * credit note is: Article 226b of the VAT Directive asks a document amending
 * another for a specific and unambiguous reference to it, and a slip that says
 * money left the till without saying which sale it came out of is the one a
 * business cannot defend.
 */
function negate(document: ReceiptDocument): ReceiptDocument {
  return {
    ...document,
    lines: document.lines.map((l) => ({
      ...l,
      netCents: -l.netCents,
      taxCents: -l.taxCents,
      grossCents: -l.grossCents,
    })),
    subtotalCents: -document.subtotalCents,
    discountCents: -document.discountCents,
    serviceCharge: document.serviceCharge
      ? {
          ...document.serviceCharge,
          cents: -document.serviceCharge.cents,
          taxCents: -document.serviceCharge.taxCents,
        }
      : null,
    compCents: -document.compCents,
    taxes: document.taxes.map((t) => ({
      ...t,
      netCents: -t.netCents,
      taxCents: -t.taxCents,
    })),
    taxCents: -document.taxCents,
    totalCents: -document.totalCents,
    dueCents: -document.dueCents,
    roundingCents: -document.roundingCents,
    paidCents: -document.paidCents,
    payments: document.payments.map((p) => ({
      ...p,
      amountCents: -p.amountCents,
    })),
  };
}

export type Receipt = typeof receipts.$inferSelect;

/**
 * The receipt for this sale, made if it does not exist yet.
 *
 * The number is taken from the platform's locked counter inside the same
 * transaction as the row, so a document that fails to write gives its number
 * back rather than leaving a hole in a sequence somebody will later be asked
 * to explain.
 *
 * Minted when a receipt is first wanted rather than at the moment of tender,
 * which is a deliberate choice with a cost: the sequence numbers the receipts
 * that exist, not the sales that happened. That is what Article 226(2) asks
 * for — a number that uniquely identifies the *invoice* — and it keeps a
 * failure to write a document from being able to cost a sale. The regimes that
 * want a number against every sale whether or not anybody wanted paper want a
 * great deal more than that as well, and are named at the top of this file.
 */
export async function receiptFor(
  orgId: string,
  ticket: typeof tickets.$inferSelect,
  kind: "sale" | "refund" = "sale",
): Promise<Receipt> {
  const [existing] = await db
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.organizationId, orgId),
        eq(receipts.ticketId, ticket.id),
        eq(receipts.kind, kind),
      ),
    )
    .limit(1);
  if (existing) return existing;

  // A refund names the sale it reverses, and the sale's own receipt has to
  // exist to be named. It usually does; when the customer took no paper the
  // first time, it is minted now so the receipt it names is a real document.
  const reversed =
    kind === "refund" ? await receiptFor(orgId, ticket, "sale") : null;

  const token = newToken();
  const issuedAt = new Date();

  try {
    return await db.transaction(async (tx) => {
      const sequence = Number(
        await nextSequenceNumber(tx, orgId, "pos-receipt", (n) => String(n)),
      );
      const number = `R-${String(sequence).padStart(6, "0")}`;
      const document = await buildReceipt(orgId, ticket, {
        number,
        kind,
        issuedAt,
        token,
        reverses: reversed
          ? { number: reversed.number, at: reversed.issuedAt.toISOString() }
          : null,
      });
      const [row] = await tx
        .insert(receipts)
        .values({
          organizationId: orgId,
          ticketId: ticket.id,
          orderId: ticket.orderId,
          number,
          sequence,
          kind,
          reversesReceiptId: reversed?.id ?? null,
          token,
          document: document as unknown as Record<string, unknown>,
          issuedAt,
        })
        .returning();
      if (!row) throw new Error("issuing the receipt returned no row");
      return row;
    });
  } catch (err) {
    // Two tills asking for the same receipt in the same moment. One wrote it;
    // the other reads what was written rather than minting a second number for
    // one sale.
    const [raced] = await db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.organizationId, orgId),
          eq(receipts.ticketId, ticket.id),
          eq(receipts.kind, kind),
        ),
      )
      .limit(1);
    if (raced) return raced;
    throw err;
  }
}

/**
 * Hand it over, and write down that it was handed over.
 *
 * Copy 1 is the original; everything after it is a reprint and says so on its
 * face. The log is the control, because a member of staff reprinting one sale
 * six times at the end of a shift is a pattern worth being able to see, and a
 * counter of six explains nothing about when or by whom.
 */
export async function issueReceipt(
  orgId: string,
  receipt: Receipt,
  by: { userId: string | null; channel: string; sentTo?: string | null },
): Promise<{ copyNumber: number; reprint: boolean }> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const [last] = await db
      .select({ copyNumber: receiptIssues.copyNumber })
      .from(receiptIssues)
      .where(eq(receiptIssues.receiptId, receipt.id))
      .orderBy(desc(receiptIssues.copyNumber))
      .limit(1);
    const copyNumber = (last?.copyNumber ?? 0) + 1;
    const [row] = await db
      .insert(receiptIssues)
      .values({
        organizationId: orgId,
        receiptId: receipt.id,
        copyNumber,
        channel: by.channel,
        sentTo: by.sentTo ?? null,
        userId: by.userId,
      })
      // Two people printing at once take different copy numbers rather than
      // one of them losing their print.
      .onConflictDoNothing()
      .returning();
    if (row) return { copyNumber, reprint: copyNumber > 1 };
  }
  throw new Error("could not record the receipt being printed");
}

/**
 * A till prints in the convention of the country it stands in — the seller's,
 * which is already on the document because the tax rules needed it. `en` on
 * its own wrote a German total as `1,279.97 €` on a receipt handed over a
 * counter in Berlin.
 */
const currencyFormat = (currency: string, country: string | null) =>
  new Intl.NumberFormat(moneyLocale(country), {
    style: "currency",
    currency,
  });

/**
 * The receipt as a printer sees it.
 *
 * Forty columns of plain text, which is an 80mm roll at the ordinary font and
 * is also perfectly readable in an email and on a screen. Nothing here knows
 * about ESC/POS or a particular printer: the document is the product, and the
 * transport it travels over is the next block's problem.
 */
export function renderReceiptText(
  document: ReceiptDocument,
  opts: { copyNumber?: number } = {},
): string {
  const width = 40;
  const money = currencyFormat(document.currency, document.seller.country);
  const out: string[] = [];
  const centre = (text: string) =>
    text.length >= width
      ? text
      : " ".repeat(Math.floor((width - text.length) / 2)) + text;
  const row = (left: string, right: string) => {
    const gap = Math.max(1, width - left.length - right.length);
    return left + " ".repeat(gap) + right;
  };
  // `Intl` puts a non-breaking space between a symbol and its number, which a
  // thermal printer has no glyph for and an email client renders as `Â`. The
  // receipt is 40 columns of plain text; an ordinary space is what it wants.
  const cash = (cents: number) =>
    money.format(cents / 100).replace(/\p{Zs}/gu, " ");

  out.push(centre(document.seller.name));
  for (const part of (document.seller.address ?? "").split("\n")) {
    if (part.trim()) out.push(centre(part.trim()));
  }
  for (const n of registrationNumbers({
    ...document.seller,
    countryCode: document.seller.country,
  })) {
    out.push(centre(`${n.label}: ${n.value}`));
  }
  out.push("");

  if (document.rehearsal) {
    out.push(centre("*** NOT A SALE ***"));
    out.push(centre("the till was being tested"));
    out.push(centre("no money changed hands"));
    out.push("");
  }

  if (document.kind === "refund") {
    out.push(centre("REFUND"));
    if (document.reverses) {
      out.push(centre(`of receipt ${document.reverses.number}`));
    }
    out.push("");
  }

  /*
   * A reprint says so, loudly and at the top.
   *
   * Two identical pieces of paper are two claims that money changed hands, and
   * the second one is the one that ends up attached to an expense claim. This
   * is the whole reason the copy number exists.
   */
  const copy = opts.copyNumber ?? 1;
  if (copy > 1) {
    out.push(centre("*** REPRINT ***"));
    out.push(centre(`copy ${copy} of ${document.number}`));
    out.push(centre(`issued ${wallClock(document.issuedAt, document.zone)}`));
    out.push("");
  }

  out.push(row(document.number, wallClock(document.sale.at, document.zone)));
  out.push(
    row(
      `Sale ${document.sale.orderNumber ?? document.sale.ticketNumber}`,
      document.sale.terminalId ?? "",
    ),
  );
  if (document.sale.servedBy) out.push(`Served by ${document.sale.servedBy}`);
  out.push("-".repeat(width));

  for (const line of document.lines) {
    /*
     * Before tax where the till adds tax at the end, so the lines add up to
     * the subtotal under them. A Montreal receipt read "1 x Pâté $114.98"
     * above "Subtotal $100.00".
     */
    const shown = document.pricesIncludeTax ? line.grossCents : line.netCents;
    out.push(row(`${line.quantity} x ${line.name}`, cash(shown)));
    for (const modifier of line.modifiers) {
      out.push(`   + ${modifier.name}`);
    }
    // A different mark from a modifier's, because it is a different kind of
    // thing: nobody is being charged for it, and the kitchen reads it as an
    // instruction rather than as something added.
    if (line.note) out.push(`   * ${line.note}`);
  }

  out.push("-".repeat(width));
  out.push(row("Subtotal", cash(document.subtotalCents)));
  if (document.discountCents !== 0) {
    out.push(row("Discount", cash(-document.discountCents)));
  }
  if (document.serviceCharge) {
    out.push(row("Service charge", cash(document.serviceCharge.cents)));
    if (document.serviceCharge.note) out.push(document.serviceCharge.note);
  }
  for (const tax of document.taxes) {
    out.push(
      row(`${tax.label} ${percentFromPpm(tax.ratePpm)}%`, cash(tax.taxCents)),
    );
  }
  out.push(row("Total", cash(document.totalCents)));
  if (document.compCents !== 0) {
    out.push(row("Comp", cash(-document.compCents)));
  }
  if (document.roundingCents !== 0) {
    out.push(row("Cash rounding", cash(document.roundingCents)));
  }
  out.push(
    row(
      document.kind === "refund" ? "Refunded" : "Paid",
      cash(document.paidCents),
    ),
  );
  for (const payment of document.payments) {
    out.push(row(`  ${payment.method}`, cash(payment.amountCents)));
  }

  if (document.url) {
    out.push("");
    out.push(centre("Your receipt:"));
    out.push(centre(document.url));
  }
  out.push("");
  return out.join("\n");
}

/**
 * A moment as the business's clock showed it.
 *
 * This printed the UTC instant, so a sale at half past eight in the evening
 * in New York was dated half past midnight the next day. With no zone known
 * it stays UTC, and says so rather than passing for local time.
 */
function wallClock(iso: string, zone: string | null | undefined): string {
  const p = partsIn(new Date(iso), zone ?? null);
  const two = (n: number) => String(n).padStart(2, "0");
  const text = `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hours)}:${two(p.minutes)}`;
  return zone ? text : `${text} UTC`;
}

/** The same thing a browser or an email client can show. */
function renderReceiptHtml(document: ReceiptDocument, copyNumber: number) {
  const text = renderReceiptText(document, { copyNumber })
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;");
  return `<pre style="font:13px/1.4 ui-monospace,Menlo,Consolas,monospace">${text}</pre>`;
}

/**
 * The digital receipt as something a phone can read off the screen.
 *
 * The address exists and is printed, and nobody types thirty-odd characters
 * at a counter with a queue behind them — which made "show them the code" half
 * a feature. SVG, so the same string is right on a till screen and on an 80mm
 * roll, and no raster encoder is involved. Medium error correction survives a
 * fingerprint on the glass.
 *
 * The encoder is `uqr`, already in this repository for the short-link module's
 * codes. It is the one thing here that must not be hand-rolled: a subtly wrong
 * error-correction table is a code that scans on one phone in three.
 */
function qrFor(url: string | null): string | null {
  return url ? renderSVG(url, { ecc: "M", border: 2 }) : null;
}

/** Everything a caller gets back about one receipt. */
function answer(receipt: Receipt, copyNumber: number) {
  const document = receipt.document as unknown as ReceiptDocument;
  return {
    receipt: {
      number: receipt.number,
      kind: receipt.kind,
      issuedAt: receipt.issuedAt,
      token: receipt.token,
      copyNumber,
      reprint: copyNumber > 1,
    },
    document,
    text: renderReceiptText(document, { copyNumber }),
    qrSvg: qrFor(document.url),
  };
}

/** The ticket, if it is this business's. */
async function ticketFor(orgId: string, id: string) {
  const [ticket] = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, id), eq(tickets.organizationId, orgId)))
    .limit(1);
  return ticket ?? null;
}

export function registerReceipts(ctx: ModuleContext) {
  /**
   * Give the customer their receipt: on paper, by email, or as a code.
   *
   * The same call every time, whichever way it goes out, because they are the
   * same document — and each one is logged, so a second copy is visibly a
   * second copy rather than another original.
   */
  ctx.app.post(
    "/api/pos/tickets/:id/receipt",
    requireSession(),
    requirePermission({ pos: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const ticket = await ticketFor(orgId, c.req.param("id") ?? "");
      if (!ticket) return c.json({ error: "no such ticket" }, 404);
      if (ticket.status !== "closed") {
        return c.json(
          {
            error: "nobody has paid for that yet — there is nothing to receipt",
          },
          409,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        kind?: string;
        channel?: string;
        email?: string;
        terminalId?: string;
      };
      const kind = asChoice(body.kind, "kind", ["sale", "refund"], "sale");
      const channel = asChoice(
        body.channel,
        "channel",
        ["print", "email", "screen"],
        "print",
      );
      const to = asText(body.email, "email").trim();
      if (channel === "email" && !to.includes("@")) {
        return c.json({ error: "where should it be sent?" }, 400);
      }
      /*
       * Emailing it is not reading it.
       *
       * The whole route asked for `pos: ["read"]`, and the email channel sends
       * a customer's receipt — what they bought and what they paid — to whatever
       * address the caller types, over the business's name. A reader could mail
       * any sale to anybody.
       *
       * `sell` rather than something stronger, because the person who serves is
       * the person who hands over a receipt: the seeded `till` policy carries
       * it, so nothing a cashier does changes. Printing and showing it on screen
       * stay at read — paper and a screen reach whoever is standing there.
       */
      if (
        channel === "email" &&
        !(await mayAccess(c.req.raw.headers, { pos: ["sell"] }))
      ) {
        return c.json(
          {
            error:
              "sending a receipt to an address needs pos: sell; it can be printed or shown on screen",
          },
          403,
        );
      }

      /*
       * Before a copy is numbered, not after. Issuing first logged a copy as
       * sent to an address when nothing went out, and the next one printed
       * said "copy 3" to somebody who had only ever held one.
       */
      if (channel === "email" && !mailConfigured()) {
        return c.json(
          { error: "this instance has no mail set up, so print it instead" },
          409,
        );
      }

      if (kind === "refund") {
        // A credit note for a refund nobody made is a document saying money
        // left the till when it did not.
        const [given] = await db
          .select({ id: adjustments.id })
          .from(adjustments)
          .where(
            and(
              eq(adjustments.organizationId, orgId),
              eq(adjustments.ticketId, ticket.id),
              eq(adjustments.kind, "refund"),
            ),
          )
          .limit(1);
        if (!given) {
          return c.json({ error: "that sale has not been refunded" }, 409);
        }
      }

      const receipt = await receiptFor(orgId, ticket, kind);
      const { copyNumber } = await issueReceipt(orgId, receipt, {
        userId: c.get("session").user.id,
        channel,
        sentTo: channel === "email" ? to : null,
      });
      const out = answer(receipt, copyNumber);

      if (channel === "email") {
        await emailAdapter().send({
          to,
          subject: `Your receipt ${receipt.number}`,
          html: renderReceiptHtml(out.document, copyNumber),
          // The laid-out receipt as the plain part, not one derived from it.
          text: out.text,
        });
      }

      /*
       * Paper, when there is a printer to put it on.
       *
       * `print` meant the browser's own print dialog until there was a roll to
       * send to, and it still does when there is not — a till on a laptop with
       * no printer is a shape this supports and always did. What it must never
       * do is fail the call: the receipt is issued, the copy is logged and the
       * sale is finished, so a printer with no paper in it is something the
       * screen says rather than an error that undoes any of that.
       */
      const printer =
        channel === "print"
          ? await receiptPrinterFor(orgId, body.terminalId ?? null)
          : null;
      const printed = printer
        ? await deliver(printer, { kind: "receipt", body: out.text })
        : null;

      return c.json({
        ...out,
        channel,
        sentTo: channel === "email" ? to : null,
        printedOn: printer ? printer.label : null,
        printError: printed && !printed.ok ? printed.why : null,
        // Queued rather than printed: a polling printer collects within a poll,
        // so the counter is told "it is on its way" rather than "it is in your
        // hand" — which is the difference somebody standing there can see.
        printQueued:
          printed?.ok && "queued" in printed ? printed.queued : false,
      });
    },
  );

  /**
   * The day after, when somebody asks for a copy of Tuesday's coffee.
   *
   * A manager's read: a list of receipts is a list of takings, and the till's
   * own permission for anything that shows what a shift took is `pos:manage`.
   *
   * A hundred at a time, newest first, and `before` — the receipt sequence to
   * read below — for the next hundred. It was the newest hundred and nothing
   * else, which a café passes by lunchtime: Tuesday's coffee had been issued
   * and no screen could reach it.
   */
  ctx.app.get(
    "/api/pos/receipts",
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const before = asWholeNumberOrNothing(c.req.query("before"), "before");
      const rows = await db
        .select()
        .from(receipts)
        .where(
          and(
            eq(receipts.organizationId, orgId),
            before === null ? undefined : lt(receipts.sequence, before),
          ),
        )
        .orderBy(desc(receipts.sequence))
        .limit(100);
      return c.json({
        // What to ask for next, or nothing when this was the last page.
        before: rows.length === 100 ? (rows.at(-1)?.sequence ?? null) : null,
        receipts: rows.map((row) => ({
          number: row.number,
          kind: row.kind,
          ticketId: row.ticketId,
          issuedAt: row.issuedAt,
          totalCents:
            (row.document as unknown as ReceiptDocument).paidCents ?? 0,
        })),
      });
    },
  );

  /**
   * The customer's own copy, with no account anywhere.
   *
   * This is the other half of digital delivery: the till shows the address, the
   * customer photographs it, and nobody types an email at a counter with a
   * queue behind them. The token is the whole authorisation, which is the same
   * bargain Shop already makes with an order's own link — and it is worth
   * saying that it is a bargain: anybody holding the address can read that one
   * receipt, which is exactly what handing somebody a piece of paper does.
   *
   * Not closed by putting the till away. The link was handed to a customer
   * who did not choose that, and links already given out stay open — the same
   * rule Documents' share page and the SEO client report follow. It is a read
   * of one receipt that already exists; nothing new is rung up through it.
   */
  ctx.app.get("/api/pos/r/:token", async (c: RouteContext) => {
    const [row] = await db
      .select()
      .from(receipts)
      .where(eq(receipts.token, c.req.param("token") ?? ""))
      .limit(1);
    if (!row) return c.json({ error: "not found" }, 404);
    const document = row.document as unknown as ReceiptDocument;
    // Plain text, because a receipt is plain text and a customer following a
    // code from a till screen wants to read it, not to install anything.
    return c.text(renderReceiptText(document), 200, {
      "content-type": "text/plain; charset=utf-8",
    });
  });
}
