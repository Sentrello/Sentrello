import { and, db, eq, schema } from "@sentrello/db";
import {
  bpToPpm,
  type Discount,
  type DocumentLine,
  documentTotals,
  lineAmountCents,
  MoneyError,
} from "@sentrello/db/money";
import { ownedIds } from "@sentrello/db/owned";
import {
  asChoice,
  asIdOrNothing,
  asList,
  asTextOrNothing,
  asWholeNumberOrNothing,
  fits,
  noughtOrMore,
  RequestFieldError,
} from "@sentrello/db/request-values";

/**
 * Writing an invoice or a quote, and the tax breakdown that goes with it.
 *
 * One path for both, because they are the same document at different moments: a
 * quote is what is being asked for, an invoice is what is owed, and the
 * arithmetic that decides either is identical. Two nearly identical services
 * drift apart — quote totals that stop carrying the banded tax invoices do is
 * how it shows.
 *
 * Everything here runs inside the caller's transaction. A document whose lines
 * were written but whose tax bands were not is a document that will report one
 * figure on screen and another on a tax return.
 */

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface IncomingLine {
  billableItemId?: string | null;
  description?: unknown;
  /** Whole units, or thousandths for the fractional case. One or the other. */
  quantity?: unknown;
  quantityMilli?: unknown;
  /**
   * The price of one, in cents.
   *
   * Both spellings are accepted. `unitPrice` is what the recurring job, the
   * project and deal modules and every existing screen send; `unitPriceCents`
   * is the clearer name and what the column is called. Renaming without
   * accepting the old one would have silently refused every caller that has
   * been working for months.
   */
  unitPriceCents?: unknown;
  unitPrice?: unknown;
  unit?: unknown;
  taxDefinitionId?: string | null;
  /**
   * Every named rate on the line, in charging order.
   *
   * The multi-tax spelling — Canada's GST beside a PST is two entries here.
   * `taxDefinitionId` above remains the single-tax spelling every existing
   * caller sends; a line that sends both is read from this list alone.
   */
  taxDefinitionIds?: unknown;
  /** Millionths — 99,750 is 9.975%. Wins when both rate fields are sent. */
  taxRatePpm?: unknown;
  /** @deprecated Basis points, read as `bp × 100`. */
  taxRateBp?: unknown;
  /** Which invoice it came from, when several were merged. */
  sourceNumber?: string | null;
}

export interface PreparedDocument {
  lines: {
    billableItemId: string | null;
    description: string;
    quantity: number;
    quantityMilli: number;
    unitPriceCents: number;
    unit: string;
    taxDefinitionId: string | null;
    taxRateBp: number;
    taxRatePpm: number;
    /** Frozen copies of every named rate on the line; null for a bare rate. */
    taxes:
      | {
          taxDefinitionId: string | null;
          name: string;
          rateBp: number;
          ratePpm: number;
          categoryCode: string;
          compound: boolean;
        }[]
      | null;
    sortOrder: number;
    sourceNumber: string | null;
  }[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  bands: ReturnType<typeof documentTotals>["bands"];
}

/**
 * A document's lines as a request sends them: a list of objects, or a 400
 * naming the entry. Each line's own fields are read where they are priced.
 * A `null` among them reached `line.taxDefinitionIds` and was a 500, and a
 * `lines` that was not a list was taken as "leave the lines as they are".
 */
export function readLines(value: unknown): IncomingLine[] {
  return asList(value, "lines").map((line, i) => {
    if (typeof line !== "object" || line === null || Array.isArray(line)) {
      throw new RequestFieldError(
        `lines[${i}]`,
        `lines[${i}] has to be a line, an object of its fields`,
      );
    }
    return line as IncomingLine;
  });
}

/**
 * Quantity, in thousandths.
 *
 * A line may arrive either way: the screens send `quantityMilli` so "1.5
 * hours" survives, and everything written before them sends a whole
 * `quantity`. Accepting both means the older callers keep working rather than
 * silently billing a quarter of a day as nothing.
 */
function quantityMilliOf(line: IncomingLine, index: number): number {
  if (line.quantityMilli !== undefined) {
    const value = line.quantityMilli;
    if (!Number.isInteger(value)) {
      throw new MoneyError(
        `line ${index + 1}: quantityMilli must be whole thousandths`,
      );
    }
    // A minus is refused as a minus: -5000 is whole thousandths, and was told
    // it was not.
    return noughtOrMore(value as number, `lines[${index}].quantityMilli`);
  }
  const whole = line.quantity ?? 1;
  if (typeof whole !== "number" || !Number.isFinite(whole)) {
    throw new MoneyError(`line ${index + 1}: quantity must be a number`);
  }
  noughtOrMore(whole, `lines[${index}].quantity`);
  return Math.round(whole * 1000);
}

/**
 * Everything a document needs written, worked out before anything is written.
 *
 * The tax rates are read from the definitions rather than trusted from the
 * browser: a line that names a rate must be charged at what that rate actually
 * is, or the price on the document and the price in the tax summary are two
 * different numbers. A line that names no definition may still carry a bare
 * rate, which is what the older callers send.
 */
/**
 * Every named rate stored lines carry, for `prepareDocument`'s `keeping`.
 *
 * Read off a document's own lines before an edit, so a draft raised at a rate
 * since retired can still be saved at it.
 */
export function taxesOnLines(
  lines: {
    taxDefinitionId: string | null;
    taxes?: { taxDefinitionId: string | null }[] | null;
  }[],
): string[] {
  return lines.flatMap((line) => [
    ...(line.taxDefinitionId ? [line.taxDefinitionId] : []),
    ...(line.taxes ?? []).flatMap((t) =>
      t.taxDefinitionId ? [t.taxDefinitionId] : [],
    ),
  ]);
}

export async function prepareDocument(
  orgId: string,
  incoming: IncomingLine[],
  discount: Discount = null,
  pricesIncludeTax = false,
  /*
   * Rates the document being edited already charges.
   *
   * A retired rate is taken out of the line editor and was accepted by
   * everything behind it, so a stale screen or the API went on charging it on
   * new work — a rate retired because it changed is the old rate on today's
   * invoice. Refused now, except on the document that already carries it.
   */
  keeping: readonly string[] = [],
): Promise<PreparedDocument> {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    throw new MoneyError("a document needs at least one line");
  }

  /**
   * The named rates on a line, whichever way they were spelled.
   *
   * The multi-tax list wins when both arrive, because a browser that sends
   * both is a browser that was showing the list. A duplicate inside one line
   * is refused rather than deduplicated — charging the same tax twice is a
   * typo, and silently halving it hides the mistake from the person making it.
   */
  const idsOf = (line: IncomingLine, index: number): string[] => {
    if (line.taxDefinitionIds !== undefined) {
      if (!Array.isArray(line.taxDefinitionIds)) {
        throw new MoneyError(`line ${index + 1}: taxDefinitionIds is a list`);
      }
      const ids = line.taxDefinitionIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      if (ids.length !== line.taxDefinitionIds.length) {
        throw new MoneyError(`line ${index + 1}: unreadable tax on the line`);
      }
      if (new Set(ids).size !== ids.length) {
        throw new MoneyError(
          `line ${index + 1}: the same tax is on the line twice`,
        );
      }
      return ids;
    }
    // Text or a refusal: `{}` here was read as no tax at all.
    const one = asTextOrNothing(
      line.taxDefinitionId,
      `lines[${index}].taxDefinitionId`,
    );
    return one ? [one] : [];
  };

  const wanted = [...new Set(incoming.flatMap((l, i) => idsOf(l, i)))];

  const definitions = new Map<
    string,
    {
      name: string;
      rateBp: number;
      ratePpm: number | null;
      categoryCode: string;
      compound: boolean;
      jurisdiction: string | null;
    }
  >();
  for (const id of wanted) {
    const [found] = await db
      .select({
        id: schema.taxDefinitions.id,
        name: schema.taxDefinitions.name,
        rateBp: schema.taxDefinitions.rateBp,
        ratePpm: schema.taxDefinitions.ratePpm,
        categoryCode: schema.taxDefinitions.categoryCode,
        compound: schema.taxDefinitions.compound,
        jurisdiction: schema.taxDefinitions.jurisdiction,
        active: schema.taxDefinitions.active,
      })
      .from(schema.taxDefinitions)
      .where(
        and(
          eq(schema.taxDefinitions.id, id),
          eq(schema.taxDefinitions.organizationId, orgId),
        ),
      )
      .limit(1);
    // A rate from another business, or one that has been deleted outright, is
    // refused rather than treated as zero — charging no tax by accident is the
    // expensive direction.
    if (!found) throw new MoneyError("that tax rate does not exist");
    if (!found.active && !keeping.includes(id)) {
      throw new MoneyError(
        `${found.name} has been retired — choose a current rate`,
      );
    }
    definitions.set(id, found);
  }

  // A line drawn from the catalogue names an item of this business's, or it
  // is refused the way an item nobody has is refused.
  await ownedIds(
    schema.billableItems,
    orgId,
    incoming
      .map((line) => line.billableItemId)
      .filter((id) => id !== undefined && id !== null),
    "billableItemId",
  );

  const lines = incoming.map((line, i) => {
    const description = (
      asTextOrNothing(line.description, `lines[${i}].description`) ?? ""
    ).trim();
    if (!description)
      throw new MoneyError(`line ${i + 1}: a description is required`);

    const quantityMilli = quantityMilliOf(line, i);
    const unitPriceCents = line.unitPriceCents ?? line.unitPrice;
    if (!Number.isInteger(unitPriceCents)) {
      throw new MoneyError(
        `line ${i + 1}: unitPrice must be a whole number of cents`,
      );
    }
    /*
     * Each figure the line stores, and the one it adds to the document, has to
     * fit a 32-bit column: a $30M line was a 500 from Postgres at the insert.
     * Refused by name here, before anything is written.
     */
    fits(quantityMilli, `lines[${i}].quantityMilli`);
    fits(unitPriceCents as number, `lines[${i}].unitPriceCents`);
    fits(
      lineAmountCents(quantityMilli, unitPriceCents as number),
      `lines[${i}] (quantity × unit price)`,
    );

    // Every named rate on the line, frozen from its definition. Null when the
    // line carries only a bare rate, which is what the older callers send.
    const named = idsOf(line, i).map((id) => {
      const definition = definitions.get(id);
      if (!definition) throw new MoneyError("that tax rate does not exist");
      // A definition saved before the finer unit has only basis points;
      // ×100 is the identical rate.
      const ratePpm = definition.ratePpm ?? bpToPpm(definition.rateBp);
      return {
        taxDefinitionId: id,
        name: definition.name,
        rateBp: Math.round(ratePpm / 100),
        ratePpm,
        categoryCode: definition.categoryCode,
        compound: definition.compound,
        jurisdiction: definition.jurisdiction,
      };
    });
    const first = named[0];
    // A bare rate, or a refusal: `{}` or "20" was read as no tax.
    const barePpm = asWholeNumberOrNothing(
      line.taxRatePpm,
      `lines[${i}].taxRatePpm`,
    );
    const bareBp = asWholeNumberOrNothing(
      line.taxRateBp,
      `lines[${i}].taxRateBp`,
    );
    const taxRatePpm = first
      ? first.ratePpm
      : (barePpm ?? (bareBp === null ? 0 : bpToPpm(bareBp)));

    return {
      billableItemId: line.billableItemId ?? null,
      description,
      // Both kept: `quantity` is what everything written before this reads.
      quantity: Math.round(quantityMilli / 1000),
      quantityMilli,
      unitPriceCents: unitPriceCents as number,
      unit:
        (asTextOrNothing(line.unit, `lines[${i}].unit`) ?? "").trim() ||
        "piece",
      // The first tax also lands in the single-tax columns, so anything still
      // reading them sees a tax rather than none. The list is the truth.
      taxDefinitionId: first?.taxDefinitionId ?? null,
      taxRateBp: Math.round(taxRatePpm / 100),
      taxRatePpm,
      taxes: named.length > 0 ? named : null,
      sortOrder: i,
      sourceNumber: line.sourceNumber ?? null,
    };
  });

  const totals = documentTotals(
    lines.map(
      (l): DocumentLine => ({
        quantity: l.quantityMilli / 1000,
        unitPrice: l.unitPriceCents,
        taxRatePpm: l.taxRatePpm,
        taxDefinitionId: l.taxDefinitionId,
        taxes: l.taxes,
      }),
    ),
    discount,
    { pricesIncludeTax },
  );

  // A fixed discount of more than there is to take it off. `documentTotals`
  // caps it, which is right for a document already stored and wrong for one
  // being written: the figure typed and the figure kept were two figures.
  if (discount?.type === "amount" && totals.discount < discount.value) {
    throw new MoneyError(
      "a discount cannot be more than the subtotal it comes off",
    );
  }

  // And the document's own figures, which sum the lines and can pass the
  // ceiling when no one line does.
  fits(totals.subtotal, "subtotalCents");
  fits(totals.discount, "discountCents");
  fits(totals.tax, "taxCents");
  fits(totals.total, "totalCents");
  for (const band of totals.bands) {
    fits(band.taxableCents, `${band.name} taxable amount`);
    fits(band.taxCents, `${band.name} tax`);
  }

  return {
    lines,
    subtotalCents: totals.subtotal,
    discountCents: totals.discount,
    taxCents: totals.tax,
    totalCents: totals.total,
    bands: totals.bands,
  };
}

/**
 * Replaces a document's tax breakdown with the one just worked out.
 *
 * Deleted and rewritten rather than merged: a band that no longer applies —
 * because the only line at that rate was removed — has to disappear, and a
 * merge leaves it there reporting tax on a document that no longer charges it.
 */
export async function writeTaxBands(
  tx: Tx,
  orgId: string,
  documentType: "invoice" | "quote",
  documentId: string,
  bands: PreparedDocument["bands"],
): Promise<void> {
  await tx
    .delete(schema.documentTaxes)
    .where(
      and(
        eq(schema.documentTaxes.organizationId, orgId),
        eq(schema.documentTaxes.documentType, documentType),
        eq(schema.documentTaxes.documentId, documentId),
      ),
    );

  if (bands.length === 0) return;
  await tx.insert(schema.documentTaxes).values(
    bands.map((band) => ({
      organizationId: orgId,
      documentType,
      documentId,
      taxDefinitionId: band.taxDefinitionId,
      name: band.name,
      rateBp: band.rateBp,
      ratePpm: band.ratePpm,
      categoryCode: band.categoryCode,
      taxableCents: band.taxableCents,
      taxCents: band.taxCents,
    })),
  );
}

/**
 * The columns a document carries that no edit writes, each with why.
 *
 * Every one of these answered 200 to a PATCH and stayed as it was, so a caller
 * was told a change had been made that had not. Each is set by something that
 * happens to the document, by its own route, or once when it is raised; none
 * is typed into the form. Refused by name, which is what a caller can act on.
 */
const NOT_AN_EDIT: Record<string, string> = {
  issueDate:
    "is set when the document is raised, and a draft is dated when it is issued — send the date with the issue",
  pricesIncludeTax:
    "is the business's setting when the document was raised, kept so its total never changes under it",
  rateMicro:
    "is the exchange rate on the day the document was raised, and is fixed with it",
  kind: "is fixed when the document is raised — a credit note is raised against an invoice, not edited into one",
  referenceInvoiceId:
    "is the invoice a credit note was raised against, and is fixed with it",
  quoteId: "is set when a quote becomes this invoice",
  convertedInvoiceId: "is set when this quote becomes an invoice",
  dealId: "is the deal the quote was raised from, and is fixed with it",
  published: "is changed by sharing the document or taking it offline",
  earlyDiscountTakenCents:
    "is worked out when a payment arrives inside the early-payment offer",
  lateFeeCents: "is charged when the invoice falls late, not typed in",
};

/**
 * What an edit to a draft sent that it would not have saved, said in words.
 *
 * Each of these used to answer 200 with nothing changed: a customer sent as
 * `{}`, a discount sent without the lines it is priced with, a currency other
 * than the one the document was raised in. Null for a customer stays "leave it
 * as it is", which is what the form sends for a draft with none chosen.
 */
export function unsavedOnAnEdit(
  body: Record<string, unknown>,
  doc: { currency: string },
): string | null {
  for (const [field, reason] of Object.entries(NOT_AN_EDIT)) {
    if (body[field] !== undefined) return `${field} ${reason}`;
  }
  if (body.contactId !== undefined && body.contactId !== null) {
    asIdOrNothing(body.contactId, "contactId");
  }
  if (
    !Array.isArray(body.lines) &&
    (body.discountType !== undefined || body.discountValue !== undefined)
  ) {
    return "send the lines with the discount — a discount is priced with them";
  }
  if (body.currency !== undefined && body.currency !== doc.currency) {
    return `this was raised in ${doc.currency}, and a document's currency is fixed once raised — copy it to raise one in another`;
  }
  return null;
}

/** A discount as the browser sent it, or nothing. */
export function parseDiscount(body: {
  discountType?: unknown;
  discountValue?: unknown;
}): Discount {
  // No discount is said with nothing; an unknown kind is refused, not dropped.
  if (body.discountType == null || body.discountType === "") return null;
  const type = asChoice(body.discountType, "discountType", [
    "percent",
    "amount",
  ]);
  const value = body.discountValue;
  if (!Number.isInteger(value)) {
    throw new MoneyError(
      type === "percent"
        ? "a percentage discount is whole basis points (500 = 5%)"
        : "a fixed discount is a whole number of cents",
    );
  }
  noughtOrMore(value as number, "discountValue");
  // More than all of it was capped at all of it without a word: "150" saved
  // as a hundred per cent off, on a document that still said 150.
  if (type === "percent" && (value as number) > 10_000) {
    throw new MoneyError(
      "a percentage discount is at most 100 per cent (10000 basis points)",
    );
  }
  return { type, value: fits(value as number, "discountValue") };
}

/**
 * The early-payment offer as the browser sent it.
 *
 * Refused rather than silently dropped when it is half filled in: an offer of
 * 2% with no number of days is a discount with no deadline, which is a
 * discount for ever, and nobody would have meant that.
 */
export function parseEarlyPayment(body: {
  earlyDiscountType?: unknown;
  earlyDiscountValue?: unknown;
  earlyDiscountDays?: unknown;
}): { type: string | null; value: number; days: number | null } {
  if (body.earlyDiscountType == null || body.earlyDiscountType === "") {
    return { type: null, value: 0, days: null };
  }
  const type = asChoice(body.earlyDiscountType, "earlyDiscountType", [
    "percent",
    "amount",
  ]);
  const value = body.earlyDiscountValue;
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new MoneyError(
      type === "percent"
        ? "an early-payment percentage is whole basis points (200 = 2%)"
        : "an early-payment discount is a whole number of cents",
    );
  }
  if (type === "percent" && (value as number) > 10_000) {
    throw new MoneyError(
      "an early-payment percentage is at most 100 per cent (10000 basis points)",
    );
  }
  const days = body.earlyDiscountDays;
  if (!Number.isInteger(days) || (days as number) < 0) {
    throw new MoneyError("how many days is the offer good for?");
  }
  return {
    type,
    value: fits(value as number, "earlyDiscountValue"),
    days: fits(days as number, "earlyDiscountDays"),
  };
}

// Lives beside the documents themselves, so the bundles and the jobs that
// email an invoice can put its page up as this module does.
/**
 * What has been credited against each invoice lives in the data layer now —
 * the overdue and reminder jobs need the same sum as the routes here, and a
 * job may not import a module. Re-exported so every reader keeps one import
 * and one definition.
 */
/**
 * Whether this business quotes gross.
 *
 * Read from the business's own settings once, at the moment a document is
 * created, and then frozen onto that document — see `pricesIncludeTax` in the
 * schema. Every later edit of it reads the document's own answer, so a
 * business that changes the setting does not silently restate what it has
 * already sent.
 *
 * The function moved under `@sentrello/db` and is re-exported here. Three
 * things outside these screens need the same answer — the door a module raises
 * an invoice through, the recurring engine, and whatever bills next — and a
 * second copy of this query is the shape that eventually answers differently
 * from the first.
 */
export {
  creditedAgainst,
  quotesGross,
  shareToken,
} from "@sentrello/db/documents";
