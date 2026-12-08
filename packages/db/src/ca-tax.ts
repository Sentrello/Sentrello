import { and, eq, gte, inArray, like, lt } from "drizzle-orm";
import { db } from "./client";
import { RATE_SCALE, toBaseCents } from "./currency";
import {
  type LedgerPeriod,
  type LedgerRow,
  ledgerRows,
  periodDays,
  saleOrPurchase,
  unbandedSalesTaxCents,
} from "./ledger";
import * as schema from "./schema";

/**
 * Canadian sales tax returns, computed from the ledger.
 *
 * Canada is not one return. A business anywhere in the country files GST/HST
 * federally with the CRA; a business in British Columbia, Saskatchewan or
 * Manitoba files its province's own retail sales tax **separately**, to the
 * province; and a business in Quebec files QST with Revenu Québec — which
 * also administers that business's GST, on the same combined form, but the
 * two remain two taxes with two nets. One return with more boxes would be
 * wrong; this produces one return per authority.
 *
 * The dividing line that decides everything here is **recoverability**.
 * GST/HST paid on business purchases comes back as an input tax credit, and
 * QST comes back the same way as an input tax refund — so both returns have
 * a purchases side, and the net is collected minus recovered. PST does not
 * come back: what a business pays its own suppliers in PST is part of what
 * the thing cost, and a PST return reports what was collected, full stop.
 * Treating PST as recoverable would understate what is owed to the province
 * and overstate nothing anywhere it could be caught before an audit.
 *
 * **This computes; it does not file.** CRA NETFILE, My Business Account and
 * the provincial eTax portals are typed into by a person, and the figures
 * deserve to be seen and checked before that happens — the same reasoning
 * as the UK return, which this deliberately mirrors: every figure is read
 * from the ledger at the moment it is asked for, never from a running tally
 * that can drift from the books.
 *
 * Form shapes were checked against the sources on **15 September 2026**:
 * the CRA's "Complete and file a GST/HST return" (canada.ca) for lines 101,
 * 103–109, 110, 111, 205 and 405; Revenu Québec's FPZ-500-V for the QST
 * lines 201, 203–209 that mirror them; British Columbia's Guide to
 * completing the PST return (gov.bc.ca, form FIN 400) for boxes A–K;
 * Saskatchewan's PST return instructions (sets.saskatchewan.ca); and
 * Manitoba's RST bulletin 004 (gov.mb.ca). These change; the date travels
 * with the figures wherever they are shown.
 */

/** The account code a definition's collected tax is carried on. */
export const caTaxAccountCode = (definitionId: string): string =>
  `2200-${definitionId.slice(0, 8)}`;

export interface CaTaxDefinition {
  id: string;
  name: string;
  /** "CA", "CA-ON", "CA-QC", "CA-BC" — the authority the tax is owed to. */
  jurisdiction: string | null;
  recoverable: boolean;
}

/** Which authority's return a Canadian tax belongs on. */
export type CaReturnKind = "gst-hst" | "qst" | "pst";

/**
 * Classified from what the definition already says, not from its name.
 *
 * A non-recoverable Canadian tax is a provincial retail sales tax — BC's and
 * Saskatchewan's PST, Manitoba's RST — filed to its province. A recoverable
 * one in Quebec is QST, administered by Revenu Québec. Every other
 * recoverable one is GST or a province's HST, and they share one federal
 * return: the harmonised provinces differ in rate, never in form.
 */
export function caReturnKind(
  def: Pick<CaTaxDefinition, "jurisdiction" | "recoverable">,
): CaReturnKind {
  if (!def.recoverable) return "pst";
  if (def.jurisdiction === "CA-QC") return "qst";
  return "gst-hst";
}

/** One definition's period movement on the ledger, read entry by entry. */
export interface CaMovement {
  /** Credits less debits inside entries that touch income — collected on
   * sales, with credit notes already subtracted, since a credit note debits
   * the same account inside an entry that debits income. */
  saleCents: number;
  /** Debits less credits inside entries that touch expense — tax paid on
   * purchases, which is an input tax credit only where the tax comes back. */
  purchaseCents: number;
  /** Movements in entries that touch neither — manual adjustments, which
   * keep the account's own reading exactly as the UK return treats them. */
  aloneCreditCents: number;
  aloneDebitCents: number;
  /** Tax, and the sale it was charged on, from sales that raise no invoice —
   * a till sale, a shop order, their refunds and discounts. The entry is
   * that sale's only record in the books, so it is its document. */
  unInvoicedTaxCents: number;
  unInvoicedTaxableCents: number;
}

const emptyMovement = (): CaMovement => ({
  saleCents: 0,
  purchaseCents: 0,
  aloneCreditCents: 0,
  aloneDebitCents: 0,
  unInvoicedTaxCents: 0,
  unInvoicedTaxableCents: 0,
});

/**
 * Whether an entry's tax is already on an invoice or credit note, whose frozen
 * bands are the reconciliation column. A reversal undoes one, usually a void.
 *
 * A row with no source (one built by hand) counts as invoiced, which is what
 * every entry was taken to be before the till's sales were counted.
 */
const onAnInvoice = (source: string | null | undefined): boolean =>
  !source || /^(invoice|credit-note|reversal):/.test(source);

/**
 * Which side of the return a tax movement belongs to is read from the entry
 * it arrived in, exactly as the UK return reads it: the account alone cannot
 * say. GST collected on a sale and GST reclaimed on a purchase are different
 * lines on the same form, and a credit note's debit is a reduction of what
 * was collected — never a purchase credit.
 */
export function caTaxMovements(
  rows: LedgerRow[],
  codes: Map<string, string>,
): Map<string, CaMovement> {
  const entries = new Map<
    string,
    {
      sale: boolean;
      purchase: boolean;
      invoiced: boolean;
      /** Income less what was given back, the sale's base before tax. */
      netSaleCents: number;
      taxes: Map<string, { credit: number; debit: number }>;
    }
  >();
  for (const row of rows) {
    const entry = entries.get(row.entryId) ?? {
      sale: false,
      purchase: false,
      invoiced: onAnInvoice(row.source),
      netSaleCents: 0,
      taxes: new Map<string, { credit: number; debit: number }>(),
    };
    const side = saleOrPurchase(row);
    if (side === "sale") {
      entry.sale = true;
      entry.netSaleCents += row.creditCents - row.debitCents;
    }
    if (side === "purchase") entry.purchase = true;
    const definitionId = codes.get(row.code);
    if (definitionId) {
      const tax = entry.taxes.get(definitionId) ?? { credit: 0, debit: 0 };
      tax.credit += row.creditCents;
      tax.debit += row.debitCents;
      entry.taxes.set(definitionId, tax);
    }
    entries.set(row.entryId, entry);
  }

  const movements = new Map<string, CaMovement>();
  for (const entry of entries.values()) {
    for (const [definitionId, tax] of entry.taxes) {
      const movement = movements.get(definitionId) ?? emptyMovement();
      if (entry.sale) {
        movement.saleCents += tax.credit - tax.debit;
        if (!entry.invoiced && !entry.purchase) {
          movement.unInvoicedTaxCents += tax.credit - tax.debit;
          movement.unInvoicedTaxableCents += entry.netSaleCents;
        }
      } else if (entry.purchase) {
        movement.purchaseCents += tax.debit - tax.credit;
      } else {
        movement.aloneCreditCents += tax.credit;
        movement.aloneDebitCents += tax.debit;
      }
      movements.set(definitionId, movement);
    }
  }
  return movements;
}

/** One tax's figures, on whichever return it belongs to. */
export interface CaReturnLine {
  definitionId: string;
  name: string;
  jurisdiction: string | null;
  /** The ledger's answer: collected on sales, net of credit notes. */
  collectedCents: number;
  /** The ledger's answer for tax paid on purchases. Always zero for PST —
   * see the class comment; PST paid is cost, and a purchase entry that
   * debits a PST account is a posting to fix, not a credit to claim. */
  paidOnPurchasesCents: number;
  /** The same period's frozen document bands — the reconciliation column.
   * The two agreeing is the check an accountant runs before filing; the two
   * disagreeing is a posting bug surfaced on a screen, not at an audit. */
  documentTaxCents: number;
  documentTaxableCents: number;
}

/**
 * The GST/HST return the CRA asks for — form GST34, and the same lines
 * NETFILE asks for electronically.
 *
 * One federal return covers GST and every harmonised province's HST: the
 * provinces differ in the rate a sale carried, never in the form. Line
 * numbers are the CRA's own, because the person reading this is copying
 * figures onto a form that uses them.
 */
export interface GstHstReturn {
  /** Line 101: total sales and other revenue for the period, excluding
   * GST/HST — taxable, zero-rated and exempt alike. */
  line101SalesCents: number;
  /** Line 105: GST/HST collected or collectible, with adjustments (the
   * paper form's lines 103 + 104). Credit notes are already netted out. */
  line105CollectedCents: number;
  /** Line 108: input tax credits, with adjustments (lines 106 + 107) —
   * GST/HST the business paid on its own purchases, which comes back. */
  line108ItcsCents: number;
  /** Line 109: net tax, line 105 minus line 108. Signed: negative is a
   * refund position, claimed on line 114. */
  line109NetTaxCents: number;
  /** Lines the ledger cannot know, returned as explicit zeros rather than
   * omitted, because the boxes exist on the form and a business they apply
   * to must account for them itself: instalments paid (110), rebates (111),
   * tax on taxable real property purchases (205), other self-assessed
   * GST/HST (405). */
  line110InstalmentsCents: number;
  line111RebatesCents: number;
  line205RealPropertyCents: number;
  line405SelfAssessedCents: number;
  taxes: CaReturnLine[];
}

/**
 * The QST side of Revenu Québec's combined FPZ-500-V.
 *
 * A Quebec business files GST and QST together, to Revenu Québec — but they
 * are two taxes with two nets, and the GST side of that form is the same
 * federal return computed above. This is the QST half, whose lines mirror
 * the federal ones: 201 sales, 205 collected, 208 input tax refunds, 209
 * net. An ITR is to QST exactly what an ITC is to GST.
 */
export interface QstReturn {
  line201SalesCents: number;
  line205CollectedCents: number;
  line208ItrsCents: number;
  /** Signed, like line 109: negative is a refund position. */
  line209NetTaxCents: number;
  taxes: CaReturnLine[];
}

/**
 * A provincial retail sales tax return — BC's or Saskatchewan's PST,
 * Manitoba's RST. One per province, to that province, and deliberately
 * simple: what was sold, what was collected, what is due. There is no
 * purchases side because the tax is never recovered — that is the fact
 * about PST this whole module exists to keep straight.
 */
export interface PstReturn {
  /** "CA-BC" — the province the return is owed to. */
  jurisdiction: string;
  /** Total sales for the period, excluding tax — BC's box A asks for all
   * sales, taxable and not, and the others ask the same question. */
  salesCents: number;
  /** Collected on sales, net of credit notes and manual adjustments. */
  collectedCents: number;
  /** What is due before the province's own reductions — the on-time filing
   * commissions are conditional on conduct the ledger cannot see, so they
   * are described in the notes rather than computed here. */
  dueCents: number;
  taxes: CaReturnLine[];
}

export interface CaReturns {
  /** Base-currency cents throughout, like every ledger figure. */
  currency: string;
  /** Null when the business has no definitions of the kind — a business in
   * one province sees its own returns and never meets the machinery for a
   * province it has never charged a cent for. */
  gstHst: GstHstReturn | null;
  qst: QstReturn | null;
  pst: PstReturn[];
  /**
   * Sales tax collected in the period that belongs to no authority here.
   *
   * Every figure above is read from a definition's own account, because
   * Canada is three returns and a cent has to know which one it is on. The
   * Shop has no tax definitions — one blended rate per place — so its tax
   * posts to the shared account and none of these returns can see it.
   *
   * Stated rather than distributed: the platform genuinely cannot say
   * whether a blended 12% is five points federal and seven provincial or
   * something else, and splitting it on a guess would put a wrong number on
   * a signed return. Found 2026-09-28.
   */
  unbandedCents: number;
  /**
   * Sales tax collected under a rate that says nowhere it is owed.
   *
   * A rate typed by hand with the jurisdiction left blank posts to its own
   * account like any other, and a return is found by jurisdiction: so a
   * "TVQ 9,975 %" with no province took $9.98 on an invoice and the screen
   * showed GST alone, with no QST return and nothing saying a cent was
   * absent. Not the shared account, so `unbandedCents` never saw it either.
   *
   * Named rate by rate rather than guessed onto a return: a name is not a
   * jurisdiction. Giving the rate one moves everything it ever collected
   * onto the right return, because the account does not change. Found on
   * 7 December 2026.
   */
  unplacedRates: CaUnplacedRate[];
  /**
   * The part of `unbandedCents` that can be named after all: tax from
   * invoices whose only tax was one of these rates, posted to the shared
   * account before the rate had a jurisdiction. Still in no figure above,
   * and said by name so it is added to the right return by hand.
   */
  unbandedRates: CaUnplacedRate[];
  /**
   * Sales tax in the period under rates that are another screen's to file.
   *
   * A business with a New York rate beside its GST saw $14.98 here, $21.98
   * on the US screen and $26.98 in its tax accounts: each screen left the
   * other's rates out, rightly, and neither said so. One amount per screen,
   * so the figures here and these add up to `taxAccountsCents`.
   */
  otherScreens: TaxElsewhere[];
  /**
   * The part of `unbandedCents` no rate can claim, when the business has
   * rates on another filing screen: that screen shows the same cents. One
   * amount, said so it is not filed twice.
   */
  unbandedAlsoOn?: TaxElsewhere;
  /** The period's movement on every sales tax account, shared and own. */
  taxAccountsCents: number;
}

export interface CaUnplacedRate {
  definitionId: string;
  name: string;
  /** Collected on sales, net of credit notes and hand adjustments. */
  collectedCents: number;
  /**
   * The other filing screen that lists this same amount, when the business
   * has rates there. A rate with no jurisdiction and no regime could be
   * either's, so both show it: said, so it is not read as owed twice.
   */
  alsoOn?: "us" | "ca";
}

/** Which filing screen a rate's tax is on, from what the rate says. */
export type TaxScreen = "us" | "ca" | "other";

export interface TaxElsewhere {
  screen: TaxScreen;
  cents: number;
}

type RatePlace = { jurisdiction: string | null; regime: string | null };

/** A rate the Canadian screen files: marked Canadian, or placed in Canada. */
export const isCanadianRate = (d: RatePlace): boolean =>
  d.regime === "ca" ||
  d.jurisdiction === "CA" ||
  (d.jurisdiction ?? "").startsWith("CA-");

/** A rate the US screen files, read the way its own queries read it. */
export const isUsRate = (d: RatePlace): boolean =>
  d.regime === "us" || (d.jurisdiction ?? "").startsWith("US-");

/** The period's movement on every sales tax account: what the books say. */
export const taxAccountsCents = (rows: LedgerRow[]): number =>
  rows
    .filter((r) => r.code === "2200" || r.code.startsWith("2200-"))
    .reduce((sum, r) => sum + r.creditCents - r.debitCents, 0);

/**
 * Tax on rates' own accounts that this screen neither files nor lists.
 *
 * Read from the accounts, not by subtracting this screen's figures from the
 * total: a remainder would close the sum whatever the figures were.
 */
export function taxOnOtherScreens(
  rows: LedgerRow[],
  every: ({ id: string } & RatePlace)[],
  /** The rates this screen has, on a line or listed with no jurisdiction. */
  here: Set<string>,
): TaxElsewhere[] {
  const screenOf = new Map<string, TaxScreen | null>();
  for (const def of every) {
    screenOf.set(
      caTaxAccountCode(def.id),
      here.has(def.id)
        ? null
        : isUsRate(def)
          ? "us"
          : isCanadianRate(def)
            ? "ca"
            : "other",
    );
  }
  const cents = new Map<TaxScreen, number>();
  for (const row of rows) {
    if (!row.code.startsWith("2200-")) continue;
    // An account whose rate has gone is nobody's line, and still tax.
    const screen = screenOf.has(row.code) ? screenOf.get(row.code) : "other";
    if (!screen) continue;
    cents.set(
      screen,
      (cents.get(screen) ?? 0) + row.creditCents - row.debitCents,
    );
  }
  return [...cents]
    .filter(([, n]) => n !== 0)
    .map(([screen, n]) => ({ screen, cents: n }));
}

export interface CaDocumentFigures {
  taxCents: number;
  taxableCents: number;
}

/**
 * What each rate with no jurisdiction collected on sales in these rows.
 *
 * Read off the rate's own account, so a credit note has already come off
 * it. A rate that collected nothing is left out. Shared with the US filing
 * report, which finds its lines by jurisdiction too and missed the same
 * tax: one reading, so the two screens cannot disagree about a rate both
 * of them list.
 */
export function unplacedRatesIn(
  rows: LedgerRow[],
  noPlace: { id: string; name: string }[],
): CaUnplacedRate[] {
  const adrift = caTaxMovements(
    rows,
    new Map(noPlace.map((def) => [caTaxAccountCode(def.id), def.id])),
  );
  return noPlace.flatMap((def) => {
    const m = adrift.get(def.id);
    const collectedCents = m
      ? m.saleCents + m.aloneCreditCents - m.aloneDebitCents
      : 0;
    return collectedCents === 0
      ? []
      : [{ definitionId: def.id, name: def.name, collectedCents }];
  });
}

/**
 * The invoices and credit notes whose whole tax sat on the shared account.
 *
 * A document whose only tax was a rate with no regime posts there, and stays
 * there when the rate is later given its jurisdiction: a posted entry is not
 * rewritten. Its band then names a placed rate while its cents are in
 * `unbandedCents`, and a documents column that read the band counted them a
 * second time: the US screen showed $12.95 against $8.95 in the books. Read
 * from the entry, not from the rate, because what the rate says now is not
 * what it said on the day. Found on 8 December 2026.
 */
export function sharedAccountDocuments(rows: LedgerRow[]): Set<string> {
  const entries = new Map<string, { shared: boolean; own: boolean }>();
  for (const row of rows) {
    const id = /^(?:invoice|credit-note):(.+)$/.exec(row.source ?? "")?.[1];
    if (!id) continue;
    const entry = entries.get(id) ?? { shared: false, own: false };
    if (row.code === "2200") entry.shared = true;
    else if (row.code.startsWith("2200-")) entry.own = true;
    entries.set(id, entry);
  }
  return new Set(
    [...entries].filter(([, e]) => e.shared && !e.own).map(([id]) => id),
  );
}

/**
 * Whose the shared account's tax is, where a document's own rate says.
 *
 * A business with books in two countries had one shared figure on both
 * filing screens, whole. After its rates were placed, the Canadian screen
 * called Austin's $6.00 "the rest" and listed Canadian causes for it, the
 * figure it gave for the US rates was $6.00 short, and the two screens' own
 * figures came to $46.58 against $35.59 in the books. The entry cannot be
 * moved, and the document still knows its rate: what that rate says today
 * says which screen the cents are on. A document whose rate says nothing,
 * or whose rates disagree, is left out, and so is a sale with no document
 * at all: that tax is nobody's by name, and both screens go on showing it.
 * Found on a fresh server running 2.0.10.
 */
export async function sharedAccountByScreen(
  orgId: string,
  rows: LedgerRow[],
): Promise<Map<TaxScreen, number>> {
  const onShared = sharedAccountDocuments(rows);
  const split = new Map<TaxScreen, number>();
  if (onShared.size === 0) return split;
  const centsOf = new Map<string, number>();
  for (const row of rows) {
    if (row.code !== "2200") continue;
    const id = /^(?:invoice|credit-note):(.+)$/.exec(row.source ?? "")?.[1];
    if (!id || !onShared.has(id)) continue;
    centsOf.set(id, (centsOf.get(id) ?? 0) + row.creditCents - row.debitCents);
  }
  const bands = await db
    .select({
      documentId: schema.documentTaxes.documentId,
      jurisdiction: schema.taxDefinitions.jurisdiction,
      regime: schema.taxDefinitions.regime,
    })
    .from(schema.documentTaxes)
    .innerJoin(
      schema.taxDefinitions,
      and(
        eq(schema.documentTaxes.taxDefinitionId, schema.taxDefinitions.id),
        eq(schema.taxDefinitions.organizationId, orgId),
      ),
    )
    .where(
      and(
        eq(schema.documentTaxes.organizationId, orgId),
        eq(schema.documentTaxes.documentType, "invoice"),
        inArray(schema.documentTaxes.documentId, [...onShared]),
      ),
    );
  // One screen per document, or none: `null` once its rates disagree.
  const screenOf = new Map<string, TaxScreen | null>();
  for (const band of bands) {
    const screen: TaxScreen | null = isUsRate(band)
      ? "us"
      : isCanadianRate(band)
        ? "ca"
        : band.jurisdiction?.trim() || band.regime
          ? "other"
          : null;
    const seen = screenOf.get(band.documentId);
    screenOf.set(
      band.documentId,
      seen === undefined || seen === screen ? screen : null,
    );
  }
  for (const [id, screen] of screenOf) {
    const cents = centsOf.get(id) ?? 0;
    if (screen && cents !== 0) {
      split.set(screen, (split.get(screen) ?? 0) + cents);
    }
  }
  return split;
}

/**
 * A screen's shared-account figure and its other screens, with the shared
 * account's tax that another screen's rate collected moved from the first
 * to the second. The sum of the two does not change, so a screen still adds
 * up to the tax accounts.
 */
export function withSharedSplit<
  T extends { unbandedCents: number; otherScreens: TaxElsewhere[] },
>(
  out: T,
  split: Map<TaxScreen, number>,
  here: "us" | "ca",
  /** The filing screen that shows the same shared figure, if it has rates. */
  also: "us" | "ca" | null,
): T & { unbandedAlsoOn?: TaxElsewhere } {
  const otherScreens = new Map(
    out.otherScreens.map((o) => [o.screen, o.cents]),
  );
  let unbandedCents = out.unbandedCents;
  for (const [screen, cents] of split) {
    if (screen === here) continue;
    unbandedCents -= cents;
    otherScreens.set(screen, (otherScreens.get(screen) ?? 0) + cents);
  }
  const both = unbandedCents - (split.get(here) ?? 0);
  return {
    ...out,
    unbandedCents,
    otherScreens: [...otherScreens]
      .filter(([, n]) => n !== 0)
      .map(([screen, cents]) => ({ screen, cents })),
    ...(also && both !== 0
      ? { unbandedAlsoOn: { screen: also, cents: both } }
      : {}),
  };
}

/**
 * The returns, assembled from ledger rows and the definitions they answer
 * to. Pure over its inputs so the arithmetic is testable the way the UK
 * return's is; `caReturnsFor` below reads the database and calls this.
 */
export function caReturns(
  rows: LedgerRow[],
  definitions: CaTaxDefinition[],
  documents: Map<string, CaDocumentFigures> = new Map(),
  currency = "CAD",
  /**
   * The rates this business has ever used: charged on a document, posted
   * to, or made its default. Left out, every rate counts.
   */
  inUse?: Set<string>,
  /** The business's rates that name no jurisdiction and no regime. */
  noPlace: { id: string; name: string }[] = [],
): CaReturns {
  const codes = new Map<string, string>();
  for (const def of definitions) codes.set(caTaxAccountCode(def.id), def.id);
  const movements = caTaxMovements(rows, codes);

  const unplacedRates = unplacedRatesIn(rows, noPlace);

  /*
   * Total sales and other revenue, excluding tax — which the income accounts
   * already are, because tax posts to its own liability accounts. Income is
   * credited when earned; a debit against it is a credit note and reduces
   * the figure. The federal line 101, Quebec's 201 and BC's box A all ask
   * this same question, so it is computed once.
   */
  // Net of what was given away: Sales Discounts is income handed back, typed
  // an expense only so a P&L can show it, and a sale's figure counted it as
  // though the discount had been paid.
  const salesCents = rows
    .filter((row) => saleOrPurchase(row) === "sale")
    .reduce((sum, row) => sum + row.creditCents - row.debitCents, 0);

  const lineFor = (def: CaTaxDefinition): CaReturnLine => {
    const movement = movements.get(def.id) ?? emptyMovement();
    /*
     * The invoices' frozen bands, plus every sale that raised no invoice. A
     * till sale's tax was in the collected figure and its base was in neither
     * column, so a business with a till saw the two disagree on every return
     * and a note calling that a sign of hand posting. Found 7 December 2026.
     */
    const invoiced = documents.get(def.id) ?? { taxCents: 0, taxableCents: 0 };
    const doc = {
      taxCents: invoiced.taxCents + movement.unInvoicedTaxCents,
      taxableCents: invoiced.taxableCents + movement.unInvoicedTaxableCents,
    };
    if (!def.recoverable) {
      /*
       * PST: collected on sales, adjusted by anything posted by hand. A
       * purchase entry that debits a PST account is ignored on purpose —
       * counting it as recovered would understate what the province is
       * owed, and PST on a purchase belongs in the purchase's cost.
       */
      return {
        definitionId: def.id,
        name: def.name,
        jurisdiction: def.jurisdiction,
        collectedCents:
          movement.saleCents +
          movement.aloneCreditCents -
          movement.aloneDebitCents,
        paidOnPurchasesCents: 0,
        documentTaxCents: doc.taxCents,
        documentTaxableCents: doc.taxableCents,
      };
    }
    return {
      definitionId: def.id,
      name: def.name,
      jurisdiction: def.jurisdiction,
      collectedCents: movement.saleCents + movement.aloneCreditCents,
      paidOnPurchasesCents: movement.purchaseCents + movement.aloneDebitCents,
      documentTaxCents: doc.taxCents,
      documentTaxableCents: doc.taxableCents,
    };
  };

  const byKind = new Map<CaReturnKind, CaReturnLine[]>();
  for (const def of definitions) {
    const kind = caReturnKind(def);
    /*
     * Installing Canada's rates gives every business all of them, so a
     * Montreal business was shown empty BC, Manitoba and Saskatchewan returns.
     * A rate earns its place by being used. The federal return is everyone's,
     * so it stays even when none of its rates has been used yet.
     */
    if (inUse && !inUse.has(def.id)) {
      if (kind === "gst-hst" && !byKind.has(kind)) byKind.set(kind, []);
      continue;
    }
    const lines = byKind.get(kind) ?? [];
    lines.push(lineFor(def));
    byKind.set(kind, lines);
  }

  const sum = (lines: CaReturnLine[], pick: (l: CaReturnLine) => number) =>
    lines.reduce((total, line) => total + pick(line), 0);

  let gstHst: GstHstReturn | null = null;
  const gstLines = byKind.get("gst-hst");
  if (gstLines) {
    const collected = sum(gstLines, (l) => l.collectedCents);
    const itcs = sum(gstLines, (l) => l.paidOnPurchasesCents);
    gstHst = {
      line101SalesCents: salesCents,
      line105CollectedCents: collected,
      line108ItcsCents: itcs,
      line109NetTaxCents: collected - itcs,
      line110InstalmentsCents: 0,
      line111RebatesCents: 0,
      line205RealPropertyCents: 0,
      line405SelfAssessedCents: 0,
      taxes: gstLines,
    };
  }

  let qst: QstReturn | null = null;
  const qstLines = byKind.get("qst");
  if (qstLines) {
    const collected = sum(qstLines, (l) => l.collectedCents);
    const itrs = sum(qstLines, (l) => l.paidOnPurchasesCents);
    qst = {
      line201SalesCents: salesCents,
      line205CollectedCents: collected,
      line208ItrsCents: itrs,
      line209NetTaxCents: collected - itrs,
      taxes: qstLines,
    };
  }

  /*
   * One PST return per province: what BC is owed and what Manitoba is owed
   * are two returns to two governments, even when one business owes both.
   */
  const pstByProvince = new Map<string, CaReturnLine[]>();
  for (const line of byKind.get("pst") ?? []) {
    const jurisdiction = line.jurisdiction ?? "CA";
    const lines = pstByProvince.get(jurisdiction) ?? [];
    lines.push(line);
    pstByProvince.set(jurisdiction, lines);
  }
  const pst: PstReturn[] = [...pstByProvince.entries()]
    .map(([jurisdiction, lines]) => {
      const collected = sum(lines, (l) => l.collectedCents);
      return {
        jurisdiction,
        salesCents,
        collectedCents: collected,
        dueCents: collected,
        taxes: lines,
      };
    })
    .sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction));

  return {
    currency,
    gstHst,
    qst,
    pst,
    unbandedCents: unbandedSalesTaxCents(rows),
    unplacedRates,
    // Read from the documents, which this does not see: `caReturnsFor` fills it.
    unbandedRates: [],
    // And from every rate the business has, which this is not handed.
    otherScreens: [],
    taxAccountsCents: taxAccountsCents(rows),
  };
}

/**
 * The returns for a period, read from the database: the business's Canadian
 * tax definitions, the ledger rows, and the frozen document bands that make
 * the reconciliation column. Everything is scoped to the organization, both
 * in the queries and in the rows they join to.
 */
export async function caReturnsFor(
  orgId: string,
  period: LedgerPeriod = {},
): Promise<CaReturns> {
  const every = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      jurisdiction: schema.taxDefinitions.jurisdiction,
      recoverable: schema.taxDefinitions.recoverable,
      regime: schema.taxDefinitions.regime,
    })
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.organizationId, orgId));
  const definitionRows = every.filter(isCanadianRate);
  // No jurisdiction and no regime: a rate that belongs to no return anywhere.
  const noPlace = every.filter((d) => !d.jurisdiction?.trim() && !d.regime);
  if (definitionRows.length === 0 && noPlace.length === 0) {
    return {
      currency: "CAD",
      gstHst: null,
      qst: null,
      pst: [],
      unbandedCents: 0,
      unplacedRates: [],
      unbandedRates: [],
      otherScreens: [],
      taxAccountsCents: 0,
    };
  }

  const [org] = await db
    .select({ baseCurrency: schema.organizations.baseCurrency })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);

  const rows = await ledgerRows(orgId, period);
  const { first, last } = periodDays(period);
  /*
   * What closes the sum: the tax under rates that are another screen's, and
   * which of the rates listed here with no jurisdiction the US screen lists
   * too. Only said of a business that has US rates, or every Canadian one
   * with a blank rate would be sent to a screen it has never opened.
   */
  const alsoUs = every.some(isUsRate);
  const split = await sharedAccountByScreen(orgId, rows);
  const closed = (out: CaReturns): CaReturns =>
    withSharedSplit(
      {
        ...out,
        unplacedRates: alsoUs
          ? out.unplacedRates.map((r) => ({ ...r, alsoOn: "us" as const }))
          : out.unplacedRates,
        otherScreens: taxOnOtherScreens(
          rows,
          every,
          new Set([...definitionRows, ...noPlace].map((d) => d.id)),
        ),
      },
      split,
      "ca",
      alsoUs ? "us" : null,
    );
  if (definitionRows.length === 0) {
    // Nothing Canadian yet, and tax taken all the same under a rate that
    // could have been: said, where an empty screen said nothing.
    return closed(
      caReturns(
        rows,
        [],
        new Map(),
        org?.baseCurrency ?? "CAD",
        undefined,
        noPlace,
      ),
    );
  }
  const inUse = await caRatesInUse(orgId, definitionRows);

  /*
   * The document side: every band of Canadian tax on an invoice issued in
   * the period, converted at each document's own stored rate. Credit notes
   * subtract — a credited sale is tax the business no longer owes — which is
   * the same reading the ledger side gets from the reversal entry, so the
   * two columns measure one truth two ways.
   */
  const bands = await db
    .select({
      documentId: schema.documentTaxes.documentId,
      definitionId: schema.documentTaxes.taxDefinitionId,
      taxableCents: schema.documentTaxes.taxableCents,
      taxCents: schema.documentTaxes.taxCents,
      kind: schema.invoices.kind,
      rateMicro: schema.invoices.rateMicro,
    })
    .from(schema.documentTaxes)
    .innerJoin(
      schema.invoices,
      eq(schema.documentTaxes.documentId, schema.invoices.id),
    )
    .where(
      and(
        eq(schema.documentTaxes.organizationId, orgId),
        eq(schema.documentTaxes.documentType, "invoice"),
        eq(schema.invoices.organizationId, orgId),
        inArray(
          schema.documentTaxes.taxDefinitionId,
          definitionRows.map((d) => d.id),
        ),
        inArray(schema.invoices.status, [
          "open",
          "partial",
          "paid",
          "credited",
        ]),
        /*
         * An issue date is a day, stored at midnight UTC, and the period names
         * days (`periodDays`). Compared as days: against the period's first
         * moment in New York, an invoice issued on the 1st fell outside it —
         * while the ledger side, read on the entry's day, counted it. Before
         * the day after, so an issue date stamped later on its UTC day, as a
         * document raised before dates were days can be, is still in.
         */
        ...(first ? [gte(schema.invoices.issueDate, first)] : []),
        ...(last
          ? [
              lt(
                schema.invoices.issueDate,
                new Date(last.getTime() + 86_400_000),
              ),
            ]
          : []),
      ),
    );

  /*
   * A document whose tax is on the shared account is not on its rate's row.
   * Its cents are in `unbandedCents`, so the row showed QST collected $39.91
   * against $59.86 on the documents and blamed hand posting. Named beside
   * that figure in place of the row.
   */
  const onShared = sharedAccountDocuments(rows);
  const sharedByRate = new Map<string, number>();
  const documents = new Map<string, CaDocumentFigures>();
  for (const band of bands) {
    if (!band.definitionId) continue;
    const sign = band.kind === "credit_note" ? -1 : 1;
    const rate = band.rateMicro ?? RATE_SCALE;
    if (onShared.has(band.documentId)) {
      sharedByRate.set(
        band.definitionId,
        (sharedByRate.get(band.definitionId) ?? 0) +
          sign * toBaseCents(band.taxCents, rate),
      );
      continue;
    }
    const doc = documents.get(band.definitionId) ?? {
      taxCents: 0,
      taxableCents: 0,
    };
    doc.taxCents += sign * toBaseCents(band.taxCents, rate);
    doc.taxableCents += sign * toBaseCents(band.taxableCents, rate);
    documents.set(band.definitionId, doc);
  }

  return {
    ...closed(
      caReturns(
        rows,
        definitionRows,
        documents,
        org?.baseCurrency ?? "CAD",
        inUse,
        noPlace,
      ),
    ),
    unbandedRates: definitionRows.flatMap((def) => {
      const collectedCents = sharedByRate.get(def.id) ?? 0;
      return collectedCents === 0
        ? []
        : [{ definitionId: def.id, name: def.name, collectedCents }];
    }),
  };
}

/**
 * Which of these rates the business has ever used, in any period: one an
 * invoice, quote, credit note or bill carried, one whose account has a
 * posting, or the default. A bill counts because PST paid on one posts to no
 * tax account, and the province's return still has to show it as nothing
 * recovered. Ever rather than this period, so a quiet quarter still shows
 * a return that has to be filed as nil.
 */
async function caRatesInUse(
  orgId: string,
  definitions: { id: string }[],
): Promise<Set<string>> {
  const ids = definitions.map((d) => d.id);
  const [onDocuments, onBills, defaults, posted] = await Promise.all([
    db
      .selectDistinct({ id: schema.documentTaxes.taxDefinitionId })
      .from(schema.documentTaxes)
      .where(
        and(
          eq(schema.documentTaxes.organizationId, orgId),
          inArray(schema.documentTaxes.taxDefinitionId, ids),
        ),
      ),
    db
      .selectDistinct({ id: schema.billLines.taxDefinitionId })
      .from(schema.billLines)
      .innerJoin(schema.bills, eq(schema.bills.id, schema.billLines.billId))
      .where(
        and(
          eq(schema.bills.organizationId, orgId),
          inArray(schema.billLines.taxDefinitionId, ids),
        ),
      ),
    db
      .select({ id: schema.taxDefinitions.id })
      .from(schema.taxDefinitions)
      .where(
        and(
          eq(schema.taxDefinitions.organizationId, orgId),
          eq(schema.taxDefinitions.isDefault, true),
          inArray(schema.taxDefinitions.id, ids),
        ),
      ),
    db
      .selectDistinct({ code: schema.accounts.code })
      .from(schema.accounts)
      .innerJoin(
        schema.journalLines,
        eq(schema.journalLines.accountId, schema.accounts.id),
      )
      .where(
        and(
          eq(schema.accounts.organizationId, orgId),
          like(schema.accounts.code, "2200-%"),
        ),
      ),
  ]);
  const used = new Set<string>();
  for (const row of [...onDocuments, ...onBills, ...defaults]) {
    if (row.id) used.add(row.id);
  }
  const postedCodes = new Set(posted.map((p) => p.code));
  for (const def of definitions) {
    if (postedCodes.has(caTaxAccountCode(def.id))) used.add(def.id);
  }
  return used;
}
