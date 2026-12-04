import { and, asc, db, eq, isNotNull, ne, schema } from "@sentrello/db";
import { euCountry } from "@sentrello/db/countries";
import { CORE_ACCOUNTS, ensureAccount } from "@sentrello/db/ledger";
import { bpToPpm } from "@sentrello/db/money";
import { CANADA, saleTaxesFor, taxAccountFor } from "@sentrello/db/tax-places";

/**
 * The tax a subscriber pays, worked out from where they are.
 *
 * A plan used to carry one rate and every subscriber paid it. That is right for
 * a gym whose members all live in one town and wrong for anything sold further
 * away: a Texas business with a New York customer charged Texas tax in New
 * York, and a Vancouver business charged its own GST and PST to somebody in
 * Toronto, who owes HST. So the rate is resolved per subscriber, at every
 * invoice, from the address on their company record — the same address the
 * books copy onto the sale for the returns.
 *
 * **Where the business collects is what it has said, in its own tax rates.**
 * A rate with a jurisdiction on it ("US-TX", "US-TX-AUSTIN", "CA-BC", "DE") is
 * the business saying it is registered there, which is how Invoicing's
 * state-by-state rate lookup and its nexus watch read the same rows, and how
 * the Shop reads its rate table: no rate for a place is a business not
 * registered there, and the honest charge is nothing.
 *
 * - **United States.** The state's rate, plus any city or postcode rate for the
 *   address, exactly as Invoicing's manual table finds them. No rate for the
 *   state is no tax.
 * - **Canada.** HST in a harmonised province, GST everywhere else, and the
 *   province's own PST, RST or QST only where the business has a rate for that
 *   province.
 * - **UK and EU VAT.** A sale at home is the plan's own rate. Across an EU
 *   border, a business customer with a VAT number is reverse-charged, and a
 *   consumer pays the rate of their own country if the business has one (it is
 *   registered for the One Stop Shop) or the home rate if it has not (it is
 *   under the threshold). Outside the business's own VAT area, only a rate it
 *   holds for that country.
 *
 * **The subscription's own rate is the fallback, not a second answer.** It
 * stands where none of this can say anything: a subscriber with no address, a
 * state or province that is not written as its two-letter code, a business that
 * has never said where it is, or one that has set no rates with a jurisdiction
 * for the subscriber's market at home. Invoicing keeps the same thing — a
 * catalogue item names its tax and the line inherits it — so a plan keeps its
 * rate, and an instance that has configured nothing bills exactly what it billed
 * before.
 */

export interface SubscriberTax {
  /** The whole rate: every named tax below added together. */
  taxRatePpm: number;
  /** The one tax, or the first of several. */
  taxDefinitionId: string | null;
  /**
   * Every named tax, when there is more than one — GST beside a PST or QST, a
   * state beside a city. Goes onto the invoice line as its `taxes`, so each is
   * banded and posted to its own authority's account.
   */
  taxes?: { taxDefinitionId: string; ratePpm: number }[];
}

/** Several named taxes on one line, or the one. */
function stacked(
  taxes: { taxDefinitionId: string; ratePpm: number }[],
): SubscriberTax {
  const [first] = taxes;
  if (!first) return NONE;
  if (taxes.length === 1) {
    return {
      taxRatePpm: first.ratePpm,
      taxDefinitionId: first.taxDefinitionId,
    };
  }
  return {
    taxRatePpm: taxes.reduce((n, t) => n + t.ratePpm, 0),
    taxDefinitionId: first.taxDefinitionId,
    taxes: taxes.map((t) => ({
      taxDefinitionId: t.taxDefinitionId,
      ratePpm: t.ratePpm,
    })),
  };
}

const NONE: SubscriberTax = { taxRatePpm: 0, taxDefinitionId: null };

/** What the subscription itself carries, read the way every reader reads it. */
export function agreedTax(profile: {
  taxRatePpm: number | null;
  taxRateBp: number | null;
  taxDefinitionId: string | null;
}): SubscriberTax {
  return {
    taxRatePpm: profile.taxRatePpm ?? bpToPpm(profile.taxRateBp ?? 0),
    taxDefinitionId: profile.taxDefinitionId,
  };
}

/** The spellings of four countries people type out in full. */
const COUNTRY_NAMES: Record<string, string> = {
  USA: "US",
  "UNITED STATES": "US",
  "UNITED STATES OF AMERICA": "US",
  CANADA: "CA",
  UK: "GB",
  "UNITED KINGDOM": "GB",
  "GREAT BRITAIN": "GB",
  EL: "GR",
};

function countryCode(raw: string | null | undefined): string | null {
  const text = raw?.trim().toUpperCase() ?? "";
  const code = COUNTRY_NAMES[text] ?? text;
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

const VAT_AREA = (country: string) =>
  country === "GB" ? "GB" : euCountry(country) ? "EU" : null;

/**
 * Who is selling, where to, and the rates the business holds with a place on
 * them. Three reads, kept apart from the deciding so the deciding is a function.
 */
async function facts(orgId: string, contactId: string | null) {
  if (!contactId) return null;
  const [buyer] = await db
    .select({
      country: schema.companies.country,
      region: schema.companies.state,
      city: schema.companies.city,
      postcode: schema.companies.postcode,
      taxIdentifier: schema.companies.taxIdentifier,
      taxIdentifierValid: schema.companies.taxIdentifierValid,
    })
    .from(schema.contacts)
    .innerJoin(
      schema.companies,
      and(
        eq(schema.contacts.companyId, schema.companies.id),
        eq(schema.companies.organizationId, orgId),
      ),
    )
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, orgId),
      ),
    )
    .limit(1);
  const country = countryCode(buyer?.country);
  if (!buyer || !country) return null;

  const [org] = await db
    .select({ countryCode: schema.organizations.countryCode })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  const seller = countryCode(org?.countryCode);
  if (!seller) return null;

  const rates = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      ratePpm: schema.taxDefinitions.ratePpm,
      rateBp: schema.taxDefinitions.rateBp,
      jurisdiction: schema.taxDefinitions.jurisdiction,
      categoryCode: schema.taxDefinitions.categoryCode,
      createdAt: schema.taxDefinitions.createdAt,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.active, true),
        isNotNull(schema.taxDefinitions.jurisdiction),
        // A rate kept for purchases is not one the business charges.
        ne(schema.taxDefinitions.appliesTo, "purchases"),
      ),
    )
    /*
     * Oldest first, so the first rate for a place is the one the business set.
     * Naming a blended Shop or till sale makes a second rate for the state
     * (`saleTaxesFor`), and read as a second state tax it would be charged on
     * top of the first.
     */
    .orderBy(asc(schema.taxDefinitions.createdAt));

  const region = buyer.region?.trim().toUpperCase() ?? "";
  return {
    seller,
    buyer: {
      country,
      region: /^[A-Z]{2}$/.test(region) ? region : null,
      city: buyer.city?.trim().toUpperCase() || null,
      postcode: buyer.postcode?.trim().toUpperCase() || null,
      // Invoicing's test for a consumer: no number, or one VIES refused.
      consumer:
        !buyer.taxIdentifier?.trim() || buyer.taxIdentifierValid === false,
    },
    rates: rates
      .map((r) => ({
        id: r.id,
        name: r.name,
        ratePpm: r.ratePpm ?? bpToPpm(r.rateBp),
        jurisdiction: (r.jurisdiction ?? "").trim().toUpperCase(),
        categoryCode: r.categoryCode,
      }))
      // One rate per place: the first.
      .filter(
        (r, i, all) =>
          all.findIndex((o) => o.jurisdiction === r.jurisdiction) === i,
      ),
  };
}

type Facts = NonNullable<Awaited<ReturnType<typeof facts>>>;

function unitedStates(
  { seller, buyer, rates }: Facts,
  agreed: SubscriberTax,
): SubscriberTax {
  const american = rates.filter((r) => r.jurisdiction.startsWith("US-"));
  if (american.length === 0) return seller === "US" ? agreed : NONE;
  if (!buyer.region) return agreed;

  const state = `US-${buyer.region}`;
  const applying = american.filter(
    (r) =>
      r.jurisdiction === state ||
      (buyer.city && r.jurisdiction === `${state}-${buyer.city}`) ||
      (buyer.postcode && r.jurisdiction === `${state}-${buyer.postcode}`),
  );
  // Nothing collecting for this state: not registered there.
  if (!applying.some((r) => r.jurisdiction === state)) return NONE;
  // State and city stacked: each its own tax, owed to its own authority.
  return stacked(
    applying.map((r) => ({ taxDefinitionId: r.id, ratePpm: r.ratePpm })),
  );
}

/** Any GST-only province names the federal GST; Alberta is one. */
const GST_ONLY_PROVINCE = "AB";

async function canada(
  orgId: string,
  { seller, buyer, rates }: Facts,
  agreed: SubscriberTax,
): Promise<SubscriberTax> {
  const canadian = rates.filter(
    (r) => r.jurisdiction === "CA" || r.jurisdiction.startsWith("CA-"),
  );
  if (canadian.length === 0) return seller === "CA" ? agreed : NONE;
  const parts = buyer.region ? CANADA[buyer.region] : undefined;
  if (!parts || !buyer.region) return agreed;

  /*
   * GST and HST are federal: a business with any Canadian rate is registered
   * for them. A province's own tax needs its own registration, which is a rate
   * held for that province.
   */
  const provincial = canadian.some(
    (r) => r.jurisdiction === `CA-${buyer.region}`,
  );
  const charged = parts.filter(
    (p) => p.label === "GST" || p.label === "HST" || provincial,
  );
  const total = charged.reduce((n, p) => n + p.ratePpm, 0);

  // GST alone where the province's own tax is not charged: the federal GST.
  const region =
    charged.length === 1 && charged[0]?.label === "GST"
      ? GST_ONLY_PROVINCE
      : buyer.region;
  const taxes = await saleTaxesFor(orgId, { country: "CA", region }, total);
  return stacked(taxes ?? []);
}

/** The business's reverse-charge rate, found or made: zero, category AE. */
async function reverseCharge(orgId: string, rates: Facts["rates"]) {
  const held = rates.find((r) => r.categoryCode === "AE");
  if (held) return { taxRatePpm: 0, taxDefinitionId: held.id };
  const [existing] = await db
    .select({ id: schema.taxDefinitions.id })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.categoryCode, "AE"),
        eq(schema.taxDefinitions.active, true),
      ),
    )
    .limit(1);
  if (existing) return { taxRatePpm: 0, taxDefinitionId: existing.id };
  const [made] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: "Reverse charge",
      rateBp: 0,
      ratePpm: 0,
      categoryCode: "AE",
      appliesTo: "sales",
      regime: "eu",
      description: "VAT accounted for by the customer",
    })
    .returning({ id: schema.taxDefinitions.id });
  if (!made) throw new Error("tax definition insert returned no row");
  return { taxRatePpm: 0, taxDefinitionId: made.id };
}

function vat(
  orgId: string,
  { seller, buyer, rates }: Facts,
  agreed: SubscriberTax,
): SubscriberTax | Promise<SubscriberTax> {
  if (buyer.country === seller) return agreed;
  const there = rates.find((r) => r.jurisdiction === buyer.country);
  const held = there
    ? { taxRatePpm: there.ratePpm, taxDefinitionId: there.id }
    : null;
  if (VAT_AREA(seller) === "EU" && VAT_AREA(buyer.country) === "EU") {
    if (!buyer.consumer) return reverseCharge(orgId, rates);
    return held ?? agreed;
  }
  return held ?? NONE;
}

/** The rate and the named tax for one subscriber's invoice. */
export async function subscriberTax(
  orgId: string,
  contactId: string | null,
  agreed: SubscriberTax,
): Promise<SubscriberTax> {
  const known = await facts(orgId, contactId);
  if (!known) return agreed;
  const { country } = known.buyer;
  if (country === "US") return unitedStates(known, agreed);
  if (country === "CA") return canada(orgId, known, agreed);
  if (VAT_AREA(country)) return vat(orgId, known, agreed);
  // Outside the four markets: a sale at home keeps its rate, an export none.
  if (country === known.seller) return agreed;
  const there = known.rates.find((r) => r.jurisdiction === country);
  return there
    ? { taxRatePpm: there.ratePpm, taxDefinitionId: there.id }
    : NONE;
}

/**
 * The account a tax was credited to when a subscription invoice charged it.
 *
 * The posting's own rule for a document with one tax: a US or Canadian named
 * tax has an account of its own, anything else is on the shared Tax Payable.
 * Whatever later unwinds part of that tax has to take it off the same account.
 */
export async function taxAccountOf(
  orgId: string,
  taxDefinitionId: string | null,
): Promise<string> {
  if (taxDefinitionId) {
    const [def] = await db
      .select({
        name: schema.taxDefinitions.name,
        regime: schema.taxDefinitions.regime,
      })
      .from(schema.taxDefinitions)
      .where(
        and(
          eq(schema.taxDefinitions.id, taxDefinitionId),
          eq(schema.taxDefinitions.organizationId, orgId),
        ),
      )
      .limit(1);
    if (def && (def.regime === "us" || def.regime === "ca")) {
      return taxAccountFor(orgId, { taxDefinitionId, name: def.name });
    }
  }
  return ensureAccount(orgId, CORE_ACCOUNTS.taxPayable);
}
