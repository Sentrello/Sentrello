import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  type DbTx,
  db,
  eq,
  isNotNull,
  isUuid,
  like,
  ne,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { marketFor } from "@sentrello/db/countries";
import {
  canadianRatesFor,
  canadianRatesToAdd,
  unfiledRateFor,
} from "@sentrello/db/tax-places";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext } from "@sentrello/module-sdk";
import { subdivisionCode } from "@sentrello/module-sdk/subdivisions";
import { parseTaxDefinition } from "./catalogue";
import { US_COUNTRY } from "./us-nexus";
import { usStateCode } from "./us-nexus-thresholds";

/**
 * US sales-tax rates for an address: the seam, and the free path through it.
 *
 * There is no national sales tax. State, county, city and special districts
 * stack on one sale, there are roughly thirteen thousand taxing
 * jurisdictions, and the rates change monthly — which is why
 * locality-accurate rates are a paid data product everywhere. The shape here
 * is the one the scope settled: a **rate provider is an integration the
 * business connects on its own account** in settings, the way a card
 * processor is, so the cost and the relationship are theirs; and the
 * **manually maintained rate table stays the free path**, because most of
 * the businesses this is for charge one or two jurisdictions' rates and can
 * type them in once.
 *
 * The manual path: name each rate with its jurisdiction — "US-TX" 6.25%,
 * "US-TX-AUSTIN" 2% — and this lookup returns everything that applies to an
 * address: the state rate always, a locality rate when the city (or, failing
 * that, the postcode) names it. They land on the invoice line as stacked
 * taxes, each frozen at its own rate, each posted to its own liability
 * account. A café that only ever sells in its own town sets its combined
 * rate as the default and never meets any of this.
 */

export interface UsRateQuery {
  state: string;
  city?: string | null;
  postcode?: string | null;
}

/** One jurisdiction's rate, whoever answered. */
export interface UsRate {
  name: string;
  /** Millionths: 6.25% is 62,500. */
  ratePpm: number;
  /** "US-TX", "US-TX-AUSTIN" — where the money is owed. */
  jurisdiction: string;
}

/**
 * A rate provider a business can connect on its own account.
 *
 * Deliberately the same shape as a payment provider: credentials live with
 * the provider's own settings (sealed, never echoed), `configured` says
 * whether this organisation has switched it on, and the lookup route asks
 * providers before falling back to the manual table. Nothing in the
 * platform implements one — this is the socket, not the plug.
 */
export interface UsRateProvider {
  id: string;
  configured(orgId: string): Promise<boolean>;
  ratesFor(orgId: string, query: UsRateQuery): Promise<UsRate[]>;
}

const providers: UsRateProvider[] = [];

export function registerUsRateProvider(provider: UsRateProvider): void {
  providers.push(provider);
}

/**
 * A provider's answer, made durable.
 *
 * Whatever answers the lookup, what lands on a document is a tax
 * *definition*: named, frozen at issue, banded on the document and posted to
 * a per-jurisdiction liability account. A provider rate is therefore found
 * or created as a definition — found by jurisdiction and rate, so a
 * jurisdiction whose rate changes gets a new definition and documents issued
 * under the old one keep meaning what they meant.
 */
export async function ensureUsTaxDefinition(
  orgId: string,
  rate: UsRate,
): Promise<{ id: string; name: string; ratePpm: number }> {
  const jurisdiction = rate.jurisdiction.trim().toUpperCase();
  const [existing] = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      ratePpm: schema.taxDefinitions.ratePpm,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.jurisdiction, jurisdiction),
        eq(schema.taxDefinitions.ratePpm, rate.ratePpm),
        eq(schema.taxDefinitions.active, true),
      ),
    )
    .limit(1);
  if (existing) {
    return { ...existing, ratePpm: existing.ratePpm ?? rate.ratePpm };
  }

  const [made] = await db
    .insert(schema.taxDefinitions)
    .values({
      organizationId: orgId,
      name: rate.name,
      rateBp: Math.round(rate.ratePpm / 100),
      ratePpm: rate.ratePpm,
      categoryCode: "S",
      appliesTo: "sales",
      // US sales tax on a purchase is part of the cost, never reclaimed.
      recoverable: false,
      regime: "us",
      jurisdiction,
    })
    .returning({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      ratePpm: schema.taxDefinitions.ratePpm,
    });
  if (!made) throw new Error("tax definition insert returned no row");
  return { ...made, ratePpm: made.ratePpm ?? rate.ratePpm };
}

/**
 * The manual table's answer for an address: the state's own rates, plus any
 * locality rate the city or postcode names. Everything matches uppercased,
 * because "us-tx-austin" and "US-TX-Austin" are the same place.
 */
export async function manualUsRates(
  orgId: string,
  query: UsRateQuery,
): Promise<
  { id: string; name: string; ratePpm: number; jurisdiction: string }[]
> {
  const state = usStateCode(query.state);
  if (!state) return [];

  const rows = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      rateBp: schema.taxDefinitions.rateBp,
      ratePpm: schema.taxDefinitions.ratePpm,
      jurisdiction: schema.taxDefinitions.jurisdiction,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.active, true),
        isNotNull(schema.taxDefinitions.jurisdiction),
        or(
          like(schema.taxDefinitions.jurisdiction, `US-${state}`),
          like(schema.taxDefinitions.jurisdiction, `US-${state}-%`),
        ),
      ),
    );

  const city = query.city?.trim().toUpperCase() ?? "";
  const postcode = query.postcode?.trim().toUpperCase() ?? "";
  return rows
    .filter((row) => {
      const j = row.jurisdiction?.toUpperCase() ?? "";
      if (j === `US-${state}`) return true;
      const locality = j.slice(`US-${state}-`.length);
      return locality !== "" && (locality === city || locality === postcode);
    })
    .map((row) => ({
      id: row.id,
      name: row.name,
      ratePpm: row.ratePpm ?? row.rateBp * 100,
      jurisdiction: row.jurisdiction?.toUpperCase() ?? "",
    }));
}

/**
 * The one lookup every caller routes through: a configured provider answers
 * first; the manual table is the free path and the fallback. Either way the
 * result is a list of definition ids ready to stack on an invoice line.
 */
export async function usTaxesFor(
  orgId: string,
  query: UsRateQuery,
): Promise<{
  source: string;
  taxes: { id: string; name: string; ratePpm: number; jurisdiction: string }[];
}> {
  for (const provider of providers) {
    if (!(await provider.configured(orgId))) continue;
    const rates = await provider.ratesFor(orgId, query);
    const taxes = [];
    for (const rate of rates) {
      const definition = await ensureUsTaxDefinition(orgId, rate);
      taxes.push({
        ...definition,
        jurisdiction: rate.jurisdiction.toUpperCase(),
      });
    }
    return { source: provider.id, taxes };
  }
  return { source: "manual", taxes: await manualUsRates(orgId, query) };
}

/**
 * Where a customer is, for tax, in one query.
 *
 * The invoice form used to answer this in the browser: fetch every company,
 * find the one on the chosen contact, read its country and state. That list
 * is capped at a thousand rows, so at a business with more companies than
 * that the customer's address was simply not found — and because the address
 * only decides which rates are *offered*, the invoice went out looking
 * complete with no tax on it. Losing a row is visible; charging the wrong tax
 * is not.
 *
 * Asked here instead, where the rows are and where the country spellings are
 * already written down. Organization-scoped on both sides of the join: a
 * contact id from another business resolves to nothing, not to their
 * customer's address.
 */
async function addressOfCustomer(
  orgId: string,
  contactId: string,
): Promise<UsRateQuery | null> {
  const [row] = await db
    .select({
      country: schema.companies.country,
      state: schema.companies.state,
      city: schema.companies.city,
      postcode: schema.companies.postcode,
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
  if (!row) return null;
  if (!US_COUNTRY.has(row.country?.trim().toUpperCase() ?? "")) return null;
  const state = usStateCode(row.state);
  if (!state) return null;
  return { state, city: row.city, postcode: row.postcode };
}

/**
 * The rates a Canadian business charges this customer, from its own list.
 *
 * Place of supply follows the buyer's province, so an Ontario customer is
 * HST at 13% and a Quebec one GST and QST, whatever province the business is
 * in. A customer outside Canada is a zero-rated export. Picking an Ontario
 * customer used to leave every line on No tax, because this route only ever
 * answered for the US.
 */
/** Where a customer is, as the Canadian place-of-supply rules read it. */
async function canadianPlaceOf(
  orgId: string,
  contactId: string,
): Promise<{ country: string; region: string | null } | null> {
  const [buyer] = await db
    .select({
      country: schema.companies.country,
      state: schema.companies.state,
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
  const country = buyer?.country?.trim().toUpperCase() ?? "";
  // Nowhere said is not abroad: no suggestion rather than a zero rate.
  if (!country) return null;
  const inCanada = marketFor(country) === "CA";
  return {
    country: inCanada ? "CA" : country,
    region: inCanada ? subdivisionCode("CA", buyer?.state) : null,
  };
}

/** The business's rates for sales, retired ones only when asked for. */
async function salesRatesOnFile(
  orgId: string,
  withRetired = false,
  q: DbTx | typeof db = db,
) {
  const rows = await q
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      rateBp: schema.taxDefinitions.rateBp,
      ratePpm: schema.taxDefinitions.ratePpm,
      jurisdiction: schema.taxDefinitions.jurisdiction,
      categoryCode: schema.taxDefinitions.categoryCode,
      active: schema.taxDefinitions.active,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        withRetired ? undefined : eq(schema.taxDefinitions.active, true),
        ne(schema.taxDefinitions.appliesTo, "purchases"),
      ),
    );
  return rows.map((row) => ({
    ...row,
    ratePpm: row.ratePpm ?? row.rateBp * 100,
    jurisdiction: row.jurisdiction?.toUpperCase() ?? null,
  }));
}

async function canadianTaxesForCustomer(
  orgId: string,
  contactId: string,
): Promise<{
  taxes: { id: string; name: string; ratePpm: number; jurisdiction: string }[];
  /** What the customer's province charges and the business has no rate for. */
  missing: string[];
  /** The same, with the jurisdiction each has to carry to be matched. */
  missingRates: {
    name: string;
    ratePpm: number;
    jurisdiction: string;
    /** The business's own rate for it, on file with no jurisdiction. */
    unfiled?: string;
  }[];
}> {
  const place = await canadianPlaceOf(orgId, contactId);
  if (!place) return { taxes: [], missing: [], missingRates: [] };
  const onFile = await salesRatesOnFile(orgId);
  const toAdd = canadianRatesToAdd(onFile, place);
  return {
    taxes: canadianRatesFor(onFile, place).map(
      ({ id, name, ratePpm, jurisdiction }) => ({
        id,
        name,
        ratePpm,
        jurisdiction: jurisdiction ?? "",
      }),
    ),
    missing: toAdd.map((r) => r.name),
    missingRates: toAdd.map((rate) => {
      // On file all along, and filed nowhere: "you have no rate for it" is
      // untrue of a business looking at its own "TVQ 9,975 %".
      const unfiled = unfiledRateFor(onFile, rate);
      return {
        name: rate.name,
        ratePpm: rate.ratePpm,
        jurisdiction: rate.jurisdiction,
        ...(unfiled ? { unfiled: unfiled.name } : {}),
      };
    }),
  };
}

/**
 * Puts the rates a customer's province charges onto the business's list.
 *
 * The hint named the rate and left the rest to the person, and the rest is
 * where it went wrong: a jurisdiction nobody outside this file would guess.
 * So the hint's own button does it, and prefers a rate the business already
 * has over a second one by the same name:
 *
 * - one in use that it typed by hand with no jurisdiction — same figure, the
 *   tax's name in its own — is given the jurisdiction, which is all it lacked;
 * - one it retired comes back;
 * - otherwise the rate is added.
 *
 * The first case only happens here, on a press that names the rate. Matching
 * a rate with no jurisdiction on every invoice would be a guess about what
 * somebody meant by "QST".
 */
async function addMissingCanadianRates(orgId: string, contactId: string) {
  const place = await canadianPlaceOf(orgId, contactId);
  if (!place) return 0;
  return await db.transaction(async (tx) => {
    // One press at a time per business, or two presses add the rate twice.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`place-rates:${orgId}`}))`,
    );
    const all = await salesRatesOnFile(orgId, true, tx);
    const toAdd = canadianRatesToAdd(
      all.filter((r) => r.active),
      place,
    );
    for (const rate of toAdd) {
      const wanted = parseTaxDefinition({
        name: rate.name,
        ratePpm: rate.ratePpm,
        categoryCode: "S",
        jurisdiction: rate.jurisdiction,
      });
      /*
       * The rate in use first. A business with a QST it retired and a
       * "TVQ 9,975 %" it typed since, jurisdiction blank, had the retired one
       * brought back: the one on its invoices stayed blank, its tax stayed off
       * the QST return, and the list now offered the same tax twice. The rate
       * in use is given its jurisdiction and the retired one stays retired,
       * so there is one QST to pick and it is the one already picked.
       */
      const active = all.filter((r) => r.active);
      const own =
        unfiledRateFor(active, rate) ??
        all.find(
          (r) =>
            !r.active &&
            r.ratePpm === rate.ratePpm &&
            r.categoryCode !== "Z" &&
            r.jurisdiction === rate.jurisdiction,
        ) ??
        unfiledRateFor(all, rate);
      if (own) {
        await tx
          .update(schema.taxDefinitions)
          .set({
            active: true,
            jurisdiction: wanted.jurisdiction,
            regime: wanted.regime,
            ...(wanted.recoverable === undefined
              ? {}
              : { recoverable: wanted.recoverable }),
          })
          .where(
            and(
              eq(schema.taxDefinitions.id, own.id),
              eq(schema.taxDefinitions.organizationId, orgId),
            ),
          );
      } else {
        await tx
          .insert(schema.taxDefinitions)
          .values({ organizationId: orgId, ...wanted });
      }
    }
    return toAdd.length;
  });
}

export function registerUsRates(ctx: ModuleContext) {
  ctx.app.get(
    "/api/invoicing/us-taxes",
    requireSession(),
    requirePermission({ invoicing: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));

      /*
       * `contactId` is how the invoice form asks: it knows who the invoice is
       * for and nothing about where they are, which is the right division —
       * the address is the server's to read. A customer with no company, one
       * outside the US, or one whose state cannot be read gets an empty list
       * rather than an error: there are no local rates to offer, which is an
       * answer, not a failure.
       */
      const contactId = c.req.query("contactId");
      if (contactId) {
        const [business] = await db
          .select({ country: schema.organizations.countryCode })
          .from(schema.organizations)
          .where(eq(schema.organizations.id, orgId))
          .limit(1);
        if (marketFor(business?.country) === "CA") {
          return c.json({
            source: "place-of-supply",
            ...(await canadianTaxesForCustomer(orgId, contactId)),
          });
        }
        const where = await addressOfCustomer(orgId, contactId);
        return c.json(
          where
            ? await usTaxesFor(orgId, where)
            : { source: "none", taxes: [] },
        );
      }

      const state = c.req.query("state") ?? "";
      if (!usStateCode(state)) {
        return c.json(
          { error: "which state? (two letters, or its name)" },
          400,
        );
      }
      const result = await usTaxesFor(orgId, {
        state,
        city: c.req.query("city") ?? null,
        postcode: c.req.query("postcode") ?? null,
      });
      return c.json(result);
    },
  );

  ctx.app.post(
    "/api/invoicing/us-taxes/missing",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json().catch(() => ({}));
      const contactId = asText(body.contactId, "contactId");
      if (!isUuid(contactId)) return c.json({ error: "not found" }, 404);
      const [business] = await db
        .select({ country: schema.organizations.countryCode })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, orgId))
        .limit(1);
      // Only Canada has a table to add from; a US rate comes from a lookup.
      const added =
        marketFor(business?.country) === "CA"
          ? await addMissingCanadianRates(orgId, contactId)
          : 0;
      return c.json({ added });
    },
  );
}
