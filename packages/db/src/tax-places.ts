import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "./index";
import { ensureAccount } from "./ledger";
import { nationalFirst } from "./money";

/**
 * Which named taxes a sale at a place, at a rate, was.
 *
 * An invoice line names its tax definitions, and the posting splits its tax by
 * them onto each authority's own account — the account a US or Canadian return
 * reads. A Shop or till sale carries one blended rate per line and named
 * nothing, so its tax went to the shared Tax Payable and neither return could
 * see it. This is the naming, for a sale that has only a place and a rate.
 */

export interface TaxComponent {
  label: string;
  ratePpm: number;
}

const GST: TaxComponent = { label: "GST", ratePpm: 50_000 };

/**
 * What a Canadian province's one combined rate is made of.
 *
 * Harmonised provinces are one line, because HST *is* one tax. The rates are
 * the ones in force: Nova Scotia came down to 14% on 1 April 2025. The till
 * prints its receipts from this table too, so the receipt and the books split a
 * sale the same way.
 */
export const CANADA: Record<string, TaxComponent[]> = {
  AB: [GST],
  BC: [GST, { label: "PST", ratePpm: 70_000 }],
  MB: [GST, { label: "RST", ratePpm: 70_000 }],
  NB: [{ label: "HST", ratePpm: 150_000 }],
  NL: [{ label: "HST", ratePpm: 150_000 }],
  NS: [{ label: "HST", ratePpm: 140_000 }],
  NT: [GST],
  NU: [GST],
  ON: [{ label: "HST", ratePpm: 130_000 }],
  PE: [{ label: "HST", ratePpm: 150_000 }],
  QC: [GST, { label: "QST", ratePpm: 99_750 }],
  SK: [GST, { label: "PST", ratePpm: 60_000 }],
  YT: [GST],
};

/**
 * A Canadian rate's components, when they add up to exactly what was charged.
 *
 * A rate typed wrongly, or a province that has moved its own tax since this
 * table was written, is not split: inventing a component that was not charged
 * is a claim about money that is untrue.
 */
export function canadianComponents(
  region: string | null | undefined,
  ratePpm: number,
): TaxComponent[] | null {
  /*
   * Exactly the federal rate is the federal tax, whichever province the sale
   * was in. A shop with a Canada-wide 5% and no rate for Quebec charges a
   * Quebec sale that 5%: it is GST, short of the QST, and it was reported as
   * tax against no named tax because 5% is not what Quebec's two add up to.
   * No province's own tax is 5%, and GST and HST share one return.
   */
  if (ratePpm === GST.ratePpm) return [GST];
  const province = CANADA[(region ?? "").toUpperCase()];
  if (!province) return null;
  const sum = province.reduce((n, c) => n + c.ratePpm, 0);
  return sum === ratePpm ? province : null;
}

/** One of the business's own rates, as an invoice line would name it. */
export interface RateOnFile {
  id: string;
  name: string;
  ratePpm: number;
  /** "CA" for GST, "CA-ON" for Ontario's HST, "CA-QC" for QST. */
  jurisdiction: string | null;
  categoryCode: string;
}

/**
 * Which of a Canadian business's own rates a sale to a buyer charges.
 *
 * Place of supply follows the buyer: Quebec is GST and QST, Ontario HST at
 * 13%, Alberta GST alone, and a buyer outside Canada is a zero-rated export.
 * The same `CANADA` table the Shop and the till charge from, so an invoice
 * and a counter sale in one province agree.
 *
 * All or nothing. A Quebec buyer for whom the business has GST on file and
 * no QST gets no suggestion, because GST alone would look finished and be
 * short by 9.975%. HST is matched by rate as well as by province, since a
 * single 15% rate often covers all three Atlantic provinces that charge it.
 */
export function canadianRatesFor(
  rates: RateOnFile[],
  buyer: { country: string; region: string | null },
): RateOnFile[] {
  if (buyer.country !== "CA") {
    const zero = rates.find(
      (r) => r.categoryCode === "Z" && (r.jurisdiction ?? "").startsWith("CA"),
    );
    return zero ? [zero] : [];
  }
  const parts = canadianParts(rates, buyer.region);
  return parts.every((p) => p.rate) ? parts.flatMap((p) => p.rate ?? []) : [];
}

/**
 * The rates a Canadian buyer's province charges that the business has not
 * got, by name: "QST 9.975%".
 *
 * All or nothing is right for the suggestion and silent on its own: the
 * invoice form then filled the line with the business's default rate, so a
 * Quebec customer was charged GST alone and nothing said the QST was absent.
 * Empty for a buyer outside Canada or in no province this knows, where there
 * is nothing to be short of.
 */
export function canadianRatesMissing(
  rates: RateOnFile[],
  buyer: { country: string; region: string | null },
): string[] {
  return canadianRatesToAdd(rates, buyer).map((r) => r.name);
}

/**
 * The same, as rates that could be added: the name, the figure and the
 * jurisdiction it has to carry to count.
 *
 * The name alone sent somebody to the settings screen to add "QST 9.975%",
 * which they did, with no jurisdiction — and only "CA-QC" is matched, so the
 * hint stayed and the rate they had just made was never offered.
 */
export function canadianRatesToAdd(
  rates: RateOnFile[],
  buyer: { country: string; region: string | null },
): { label: string; name: string; ratePpm: number; jurisdiction: string }[] {
  if (buyer.country !== "CA") return [];
  const province = (buyer.region ?? "").toUpperCase();
  return canadianParts(rates, buyer.region)
    .filter((p) => !p.rate)
    .map((p) => ({
      label: p.label,
      name: `${p.label} ${p.ratePpm / 10_000}%`,
      ratePpm: p.ratePpm,
      jurisdiction: p.label === "GST" ? "CA" : `CA-${province}`,
    }));
}

/** What each tax is called on a rate typed by hand, in either language. */
const NAMES: Record<string, string> = {
  GST: "GST|TPS",
  HST: "HST|TVH",
  QST: "QST|TVQ",
  PST: "PST|TVP",
  RST: "RST|TVD",
};

/**
 * The business's own rate for a tax, typed by hand with no jurisdiction.
 *
 * The same figure, a sales rate, and the tax's name in its own: "QST 9.975%",
 * or "TVQ 9,975 %" as a Quebec business writes it. Only ever asked about a
 * tax a customer's province is known to charge. Matching a rate with no
 * jurisdiction on every invoice would be a guess about what somebody meant.
 */
export function unfiledRateFor<T extends RateOnFile>(
  rates: T[],
  want: { label: string; ratePpm: number },
): T | undefined {
  const named = new RegExp(`\\b(${NAMES[want.label] ?? want.label})\\b`, "i");
  return rates.find(
    (r) =>
      r.ratePpm === want.ratePpm &&
      r.categoryCode !== "Z" &&
      !r.jurisdiction &&
      named.test(r.name),
  );
}

/** Each tax a province charges, beside the business's own rate for it. */
function canadianParts(
  rates: RateOnFile[],
  region: string | null,
): (TaxComponent & { rate: RateOnFile | undefined })[] {
  const sales = rates.filter((r) => r.categoryCode !== "Z");
  const province = (region ?? "").toUpperCase();
  return (CANADA[province] ?? []).map((part) => {
    const own = part.label === "GST" ? "CA" : `CA-${province}`;
    const rate =
      sales.find((r) => r.jurisdiction === own && r.ratePpm === part.ratePpm) ??
      (part.label === "HST"
        ? sales.find(
            (r) =>
              (r.jurisdiction ?? "").startsWith("CA-") &&
              r.ratePpm === part.ratePpm &&
              /\bHST\b/i.test(r.name),
          )
        : undefined);
    return { ...part, rate };
  });
}

/**
 * Cents divided by weights, cumulatively, so the parts always sum to the whole.
 *
 * Rounding each part on its own leaves a cent adrift; the difference of two
 * running allocations cannot.
 */
export function apportion(cents: number, weights: number[]): number[] {
  const total = weights.reduce((n, w) => n + w, 0);
  if (total <= 0) return weights.map((_, i) => (i === 0 ? cents : 0));
  let before = 0;
  let running = 0;
  return weights.map((w) => {
    running += w;
    const upTo = Math.round((cents * running) / total);
    const part = upTo - before;
    before = upTo;
    return part;
  });
}

export interface SaleTax {
  taxDefinitionId: string;
  name: string;
  ratePpm: number;
}

/**
 * A definition, found by what makes it the same tax, or made.
 *
 * Found by jurisdiction and rate, as the US provider path has always found
 * them: a jurisdiction whose rate changes gets a new definition, and what was
 * charged under the old one keeps meaning what it meant.
 */
async function ensureDefinition(
  orgId: string,
  want: {
    name: string;
    ratePpm: number;
    regime: "us" | "ca";
    jurisdiction: string;
    recoverable: boolean;
  },
): Promise<SaleTax> {
  const [existing] = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.jurisdiction, want.jurisdiction),
        eq(schema.taxDefinitions.ratePpm, want.ratePpm),
        eq(schema.taxDefinitions.active, true),
        // A rate kept for purchases only is not the sales tax it shares a
        // number with.
        ne(schema.taxDefinitions.appliesTo, "purchases"),
      ),
    )
    .limit(1);
  if (existing) {
    return {
      taxDefinitionId: existing.id,
      name: existing.name,
      ratePpm: want.ratePpm,
    };
  }
  const [made] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: want.name,
      rateBp: Math.round(want.ratePpm / 100),
      ratePpm: want.ratePpm,
      categoryCode: "S",
      appliesTo: "sales",
      recoverable: want.recoverable,
      regime: want.regime,
      jurisdiction: want.jurisdiction,
      description: "Named for sales taken through the Shop or the till",
    })
    .returning({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
    });
  if (!made) throw new Error("tax definition insert returned no row");
  return { taxDefinitionId: made.id, name: made.name, ratePpm: want.ratePpm };
}

/**
 * The named taxes one rate at one place was, or null when it cannot be named.
 *
 * - **United States**: one tax, for the state (`US-<ST>`) at the rate charged.
 *   A blended state-and-local rate stays one figure, because that is what was
 *   charged; the return groups it under the state.
 * - **Canada**: the province's components — GST beside PST, RST or QST, or HST
 *   alone — when they add up to the rate. A province's PST and RST are not
 *   reclaimable; everything else is.
 * - **Anywhere else**: null. A VAT return reads the shared account already.
 *
 * Null for a rate of nought too: no tax was charged, so there is nothing to
 * name.
 */
export async function saleTaxesFor(
  orgId: string,
  place: { country: string | null; region: string | null },
  ratePpm: number,
): Promise<SaleTax[] | null> {
  if (ratePpm <= 0) return null;
  const country = (place.country ?? "").toUpperCase();
  const region = (place.region ?? "").toUpperCase();
  if (country === "US") {
    const jurisdiction = region ? `US-${region}` : "US";
    return [
      await ensureDefinition(orgId, {
        name: region ? `${region} sales tax` : "Sales tax",
        ratePpm,
        regime: "us",
        jurisdiction,
        recoverable: false,
      }),
    ];
  }
  if (country === "CA") {
    const parts = canadianComponents(region, ratePpm);
    if (!parts) return null;
    const named: SaleTax[] = [];
    for (const part of parts) {
      const federal = part.label === "GST";
      named.push(
        await ensureDefinition(orgId, {
          name: federal ? "GST" : `${part.label} ${region}`,
          ratePpm: part.ratePpm,
          regime: "ca",
          jurisdiction: federal ? "CA" : `CA-${region}`,
          // A province's own sales tax is a cost to a business that pays it;
          // GST, HST and QST come back as input credits.
          recoverable: part.label !== "PST" && part.label !== "RST",
        }),
      );
    }
    return named;
  }
  return null;
}

/** The account one named tax is owed on, as every posting names it. */
export function taxAccountFor(
  orgId: string,
  tax: { taxDefinitionId: string; name: string },
): Promise<string> {
  return ensureAccount(orgId, {
    code: `2200-${tax.taxDefinitionId.slice(0, 8)}`,
    name: `Tax Payable — ${tax.name}`,
    type: "liability",
  });
}

/**
 * One blended charge, divided among the taxes it was.
 *
 * In proportion to their rates — GST 5% and PST 7% on a 12% charge take five
 * twelfths and seven — each share rounded down and the spare cents given to
 * the largest. That is exactly how the till's receipt divides it, and it has
 * to be: a receipt saying GST 4 and PST 7 beside books saying 5 and 6 is the
 * customer and the return holding two different documents.
 */
export function splitCharge(
  cents: number,
  taxes: SaleTax[],
): { tax: SaleTax; cents: number }[] {
  const sign = cents < 0 ? -1 : 1;
  const whole = Math.abs(cents);
  const total = taxes.reduce((n, t) => n + t.ratePpm, 0);
  const parts = taxes.map((t) =>
    total > 0 ? Math.floor((whole * t.ratePpm) / total) : 0,
  );
  let spare = whole - parts.reduce((n, p) => n + p, 0);
  const largestFirst = taxes
    .map((t, i) => [t.ratePpm, i] as const)
    .sort((a, b) => b[0] - a[0]);
  while (spare > 0 && largestFirst.length > 0) {
    for (const [, i] of largestFirst) {
      if (spare <= 0) break;
      parts[i] = (parts[i] ?? 0) + 1;
      spare -= 1;
    }
  }
  return taxes.map((tax, i) => ({ tax, cents: sign * (parts[i] ?? 0) }));
}

/**
 * Where a posted entry put its tax, account by account, and at what rate.
 *
 * Read from the entry rather than worked out again, so whatever later takes a
 * share of that tax back — a discount at the till, a part refund — takes it
 * off the accounts the sale actually credited. `ratePpm` is the named tax's
 * own rate, and null on the shared account, which names nothing.
 */
export async function taxAccountsOf(
  orgId: string,
  source: string,
): Promise<{ accountId: string; cents: number; ratePpm: number | null }[]> {
  const rows = await db
    .select({
      accountId: schema.journalLines.accountId,
      code: schema.accounts.code,
      cents: sql<string>`sum(${schema.journalLines.creditCents} - ${schema.journalLines.debitCents})`,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .innerJoin(
      schema.accounts,
      eq(schema.journalLines.accountId, schema.accounts.id),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.journalEntries.source, source),
        sql`(${schema.accounts.code} = '2200' or ${schema.accounts.code} like '2200-%')`,
      ),
    )
    .groupBy(schema.journalLines.accountId, schema.accounts.code);
  const definitions = await db
    .select({
      id: schema.taxDefinitions.id,
      ratePpm: schema.taxDefinitions.ratePpm,
      rateBp: schema.taxDefinitions.rateBp,
    })
    .from(schema.taxDefinitions)
    .where(eq(schema.taxDefinitions.organizationId, orgId));
  const rateOf = (code: string) => {
    const prefix = code.startsWith("2200-") ? code.slice(5) : null;
    const def = prefix
      ? definitions.find((d) => d.id.startsWith(prefix))
      : undefined;
    return def ? (def.ratePpm ?? def.rateBp * 100) : null;
  };
  return rows
    .map((r) => ({
      accountId: r.accountId,
      cents: Number(r.cents),
      ratePpm: rateOf(r.code),
    }))
    .filter((r) => r.cents !== 0);
}

/**
 * A saved document's tax bands, in the order a document prints them.
 *
 * The bands are rows with no order of their own; they came back in the order
 * they were written, which before 2.0.6 was by rate. So an invoice saved
 * before then went on printing QST above GST beside newer ones that print
 * the federal tax first. The order is only ever a way of reading the rows:
 * sorted here, by the same rule a new document is totalled with, and nothing
 * stored — no amount, no rate, no row — is rewritten.
 *
 * Which bands are a whole country's is read from the tax definition as it
 * stands today. A band whose definition has gone keeps its place by rate.
 */
export async function bandsAsPrinted<
  T extends {
    taxDefinitionId: string | null;
    ratePpm: number | null;
    rateBp: number;
  },
>(
  organizationId: string,
  bands: T[],
  conn: Pick<typeof db, "select"> = db,
): Promise<T[]> {
  if (bands.length < 2) return bands;
  const ids = [
    ...new Set(
      bands.flatMap((band) =>
        band.taxDefinitionId ? [band.taxDefinitionId] : [],
      ),
    ),
  ];
  const national = new Set(
    ids.length === 0
      ? []
      : (
          await conn
            .select({
              id: schema.taxDefinitions.id,
              jurisdiction: schema.taxDefinitions.jurisdiction,
            })
            .from(schema.taxDefinitions)
            .where(
              and(
                eq(schema.taxDefinitions.organizationId, organizationId),
                inArray(schema.taxDefinitions.id, ids),
              ),
            )
        )
          .filter((d) => d.jurisdiction && !d.jurisdiction.includes("-"))
          .map((d) => d.id),
  );
  const order = nationalFirst<{ ratePpm: number; band: T }>(({ band }) =>
    national.has(band.taxDefinitionId ?? ""),
  );
  // Stable, so two bands the rule cannot tell apart stay as they were stored.
  return bands
    .map((band) => ({ band, ratePpm: band.ratePpm ?? band.rateBp * 100 }))
    .sort(order)
    .map(({ band }) => band);
}
