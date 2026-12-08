import {
  and,
  asc,
  db,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  schema,
} from "@sentrello/db";
import { dayIn, dayOf } from "@sentrello/db/day";
import { bpToPpm } from "@sentrello/db/money";
import { CANADA } from "@sentrello/db/tax-places";
import { timezoneFor } from "@sentrello/db/timezone";
import { priceIn } from "./catalogue";
import type { Executor } from "./executor";
import { boughtElsewhere } from "./external-checkout";
import { type Availability, freeToSell, freeToSellFor } from "./inventory";

/** Uncounted is unlimited, which is not the same as a count of zero. */
const freeOrNull = (a: Availability) => (a.tracked ? a.available : null);

import { canBuy, onPreorder } from "./preorder";
import {
  discountAmount,
  type OrderTotals,
  orderTotals,
  ratesFor,
  taxOf,
} from "./pricing";
import {
  shopProductCollections,
  shopProducts,
  shopRegions,
  shopTaxClasses,
  shopTaxRates,
  shopVariants,
} from "./schema";
import { shopWarehouses } from "./schema-inventory";
import {
  type Address,
  type PlaceEvidence,
  shopCheckoutLines,
  shopCheckouts,
  shopDiscounts,
  shopShippingRates,
  shopShippingZones,
} from "./schema-sales";
import { settingsFor } from "./settings";
import {
  normalisePlace,
  PlaceFieldError,
  subdivisionCode,
} from "./subdivisions";

/**
 * The basket, and everything it has to work out before somebody can pay.
 *
 * The browser holds a token. Every price, tax line and total is computed here
 * from rows here, every time it is asked — a checkout that stored its own
 * totals would keep showing yesterday's price after somebody changed one, and
 * the first anybody would know is a customer paying it.
 */

export type Checkout = typeof shopCheckouts.$inferSelect;

/** Long, random, and the only thing the storefront holds. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Where the buyer is, in the only sense a shop cares about.
 *
 * A named region wins; then the one listing their country; then the default.
 * A shop with no regions at all has none of this and prices in its own
 * currency, which is the common case.
 */
export async function regionFor(
  orgId: string,
  where: { regionId?: string | null; country?: string | null },
): Promise<typeof shopRegions.$inferSelect | null> {
  const rows = await db
    .select()
    .from(shopRegions)
    .where(eq(shopRegions.organizationId, orgId));
  if (rows.length === 0) return null;

  if (where.regionId) {
    const named = rows.find((r) => r.id === where.regionId);
    if (named) return named;
  }
  if (where.country) {
    const country = where.country.toUpperCase();
    const listed = rows.find((r) => r.countries.includes(country));
    if (listed) return listed;
  }
  return rows.find((r) => r.isDefault) ?? null;
}

/**
 * What tax applies, in millionths of the base (99,750 is 9.975%).
 *
 * The most specific rate wins: a rate naming the buyer's own subdivision
 * before one naming only their country. The US taxes by state and often by
 * city; Canada has PST and Quebec's QST beside GST/HST, and the one pair that
 * is added together rather than chosen between is described where it is done. Anywhere with no rate
 * at all is zero, which is the honest answer for a business not registered
 * there — and not a reason to refuse the sale.
 */
export async function taxRateFor(
  orgId: string,
  taxClassId: string | null,
  place: { country?: string | null; region?: string | null },
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<number> {
  const country = (place.country ?? "").toUpperCase();
  if (!country) return 0;

  let classId = taxClassId;
  if (!classId) {
    const [fallback] = await on
      .select({ id: shopTaxClasses.id })
      .from(shopTaxClasses)
      .where(
        and(
          eq(shopTaxClasses.organizationId, orgId),
          eq(shopTaxClasses.isDefault, true),
        ),
      )
      .limit(1);
    classId = fallback?.id ?? null;
  }
  if (!classId) return 0;

  const rows = await on
    .select()
    .from(shopTaxRates)
    .where(
      and(
        eq(shopTaxRates.organizationId, orgId),
        eq(shopTaxRates.taxClassId, classId),
        eq(shopTaxRates.country, country),
      ),
    );
  if (rows.length === 0) return 0;

  return rateAmong(country, (place.region ?? "").toUpperCase(), rows);
}

/** A stored rate, as much of it as choosing between rates reads. */
interface StoredRate {
  region: string | null;
  rateBp: number;
  ratePpm: number | null;
}

// Rows written before the millionths column read as `rateBp × 100`, the
// identical rate, so nothing already configured changes by a cent.
const ppmOf = (r: StoredRate) => r.ratePpm ?? bpToPpm(r.rateBp);

/**
 * What one country's rates charge in one of its regions.
 *
 * Apart from the query so the rates screen can ask the same question of the
 * rows it is about to draw: a warning worked out by a second copy of this
 * would be a warning about some other rule.
 */
function rateAmong(
  country: string,
  region: string,
  rows: StoredRate[],
): number {
  const specific = region
    ? rows.find((r) => (r.region ?? "").toUpperCase() === region)
    : undefined;
  const national = rows.find((r) => r.region === null);
  /*
   * Canada's federal tax sits under a provincial one, and somebody who knows
   * that enters them as they know them: Canada 5%, Quebec 9.975%. The most
   * specific rate then won and a $100 sale rang up $109.98, with the GST
   * dropped. Only that exact pair is read as two taxes: a whole-country rate
   * of exactly the GST and a province rate of exactly that province's own
   * tax, which alone is never what a sale there owes. A province entered as
   * its combined figure, 14.975%, is charged as entered, and a harmonized
   * province has one tax, so nothing is added to it.
   */
  const [federal, provincial] = (country === "CA" && CANADA[region]) || [];
  if (
    specific &&
    national &&
    provincial &&
    ppmOf(national) === federal?.ratePpm &&
    ppmOf(specific) === provincial.ratePpm
  ) {
    return federal.ratePpm + provincial.ratePpm;
  }
  const winner = specific ?? national;
  return winner ? ppmOf(winner) : 0;
}

/**
 * A province's rate that will quietly take the place of the federal one.
 *
 * The pair above is exact on purpose, and a near miss falls outside it:
 * Canada 5% beside Quebec 9.5% charges 9.5%, $109.50 on a $100 sale, with
 * the GST gone. Widening the pair would be guessing which tax a wrong figure
 * was meant to be, so the screen says what the rates as entered will charge
 * and what would charge both. Nothing is said about a province entered as
 * its whole tax — 14.975% for Quebec, 13% for Ontario — because replacing
 * the federal rate is what that figure is for.
 *
 * `rows` is one class's rates; the answer is keyed by rate.
 */
export function canadianRateWarnings(
  rows: (StoredRate & { id: string; country: string })[],
): Map<string, string> {
  const out = new Map<string, string>();
  const canada = rows.filter((r) => r.country.toUpperCase() === "CA");
  const national = canada.find((r) => r.region === null);
  if (!national) return out;
  const pct = (ppm: number) => `${ppm / 10_000}%`;
  for (const rate of canada) {
    const region = (rate.region ?? "").toUpperCase();
    if (!region) continue;
    const own = ppmOf(rate);
    // Charged as more than itself: the recognised pair, read as both taxes.
    if (rateAmong("CA", region, canada) !== own) continue;
    const parts = CANADA[region] ?? [];
    const whole = parts.reduce((n, part) => n + part.ratePpm, 0);
    if (parts.length > 0 && own === whole) continue;
    const provincial = parts[1];
    out.set(
      rate.id,
      `A sale in ${region} will be charged ${pct(own)}, not ${pct(own + ppmOf(national))}: this rate replaces the whole-of-Canada ${pct(ppmOf(national))} rather than adding to it.${
        provincial
          ? ` ${region}'s ${provincial.label} is ${pct(provincial.ratePpm)}. Enter exactly that to charge both taxes, or the two together as ${pct(whole)}.`
          : parts.length > 0
            ? ` The tax in ${region} is ${pct(whole)}.`
            : ""
      }`,
    );
  }
  return out;
}

/**
 * A country, its subdivision where one is known, and how we came to say so.
 *
 * `basis` and `evidence` are not decoration. A tax authority asking why a sale
 * was charged 19% is asking what placed the customer in Germany, and for a
 * download the answer cannot be "the address on the parcel" because there is
 * no parcel. Both travel onto the order and stay there.
 */
export interface Place {
  country: string | null;
  region: string | null;
  /**
   * counter — handed over where the shop stands.
   * delivery — posted to an address.
   * declared — the customer said, and the evidence agrees.
   * none — nothing established it, which is a refusal and never a zero.
   */
  basis: "counter" | "delivery" | "declared" | "none";
  evidence: PlaceEvidence[];
}

/** Two items that name different countries establish neither of them. */
export function contradicted(place: Place): boolean {
  const countries = new Set(place.evidence.map((e) => e.country));
  return countries.size > 1;
}

/** Two letters, upper case, or nothing. Never a guess. */
export function cleanCountry(input: unknown): string | null {
  const value = String(input ?? "")
    .trim()
    .toUpperCase();
  return /^[A-Z]{2}$/.test(value) ? value : null;
}

/**
 * Where the request came from, according to whatever is in front of us.
 *
 * A header a proxy already set, or nothing. Never a lookup against anybody:
 * a shop is not a reason to tell a third party who is buying what. "XX" is
 * what Cloudflare sends for an address it could not place, and is nothing.
 */
export function ipCountryOf(headers: Headers): string | null {
  for (const name of ["cf-ipcountry", "x-vercel-ip-country", "x-geo-country"]) {
    const said = cleanCountry(headers.get(name));
    if (said && said !== "XX") return said;
  }
  return null;
}

/**
 * Where the shop itself stands.
 *
 * Its own locations first. One a customer may walk into wins over a
 * stockroom they may not, which is the difference between a counter and a
 * warehouse. Failing that, the business's own address from Settings, which
 * carries a country and, since it has had one, a state or province: the
 * region is the whole answer in the US and in Canada.
 *
 * Nothing invents a default. A shop that has said nowhere gets nowhere, and
 * the caller refuses rather than charging zero.
 */
export async function shopPlace(
  orgId: string,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<Place> {
  const locations = await on
    .select({
      country: shopWarehouses.country,
      region: shopWarehouses.region,
    })
    .from(shopWarehouses)
    .where(eq(shopWarehouses.organizationId, orgId))
    .orderBy(desc(shopWarehouses.collection), asc(shopWarehouses.createdAt));
  const counter = locations.find((l) => l.country);
  const [org] = await on
    .select({
      country: schema.organizations.countryCode,
      region: schema.organizations.region,
    })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);

  const country = counter?.country ?? org?.country ?? null;
  /*
   * A location with no province borrows the business's own, when both are in
   * the same country. A Montreal shop that never filled in its location was
   * quoted GST alone at the till, and refused only when the cash was in hand.
   */
  const region =
    counter?.region ||
    (country && country === org?.country ? org?.region : null) ||
    null;
  return {
    country,
    region,
    basis: country ? "counter" : "none",
    evidence: country ? [{ kind: "shop-location", country, region }] : [],
  };
}

/** Said by the till before anything is rung up, and again at the tender. */
export const COUNTER_NO_ADDRESS =
  "the shop has no address of its own, so the tax on a counter sale cannot be worked out";
export const COUNTER_PLACE_UNKNOWN =
  "the shop has not said which state or province it is in, so the tax on a counter sale cannot be worked out. Choose it in Settings under Your business";

/**
 * Why the till cannot work out the tax on a counter sale yet, or null.
 *
 * The same checks the tender makes, asked before the first item is rung up.
 * A till that quoted $105.00 on a $100 sale in Montreal and only refused when
 * the cash was handed over had already told the customer the wrong price.
 */
export async function counterTaxProblem(
  orgId: string,
  on: Executor = db,
): Promise<string | null> {
  if (!(await chargesTaxSomewhere(orgId, on))) return null;
  const place = await shopPlace(orgId, on);
  if (!place.country) return COUNTER_NO_ADDRESS;
  if (!(await subdivisionMatters(orgId, place.country, on))) return null;
  if (!place.region) return COUNTER_PLACE_UNKNOWN;
  return subdivisionCode(place.country, place.region)
    ? null
    : `"${place.region}" is not a state or province we recognize, so the tax cannot be worked out`;
}

/**
 * Which place's tax a basket is charged, which is not one question but two.
 *
 * **A counter sale is taxed where the shop is.** The customer is standing
 * there and carrying the goods out; there is no address, and there does not
 * need to be one. That is true in all four markets this product sells into,
 * and for the same underlying reason in each: the supply happens at the
 * counter. The US sources an over-the-counter sale to the seller's location
 * in every state — origin against destination sourcing is a rule about
 * things being *shipped*. Canada's place-of-supply rules put a sale handed
 * over in a shop in that shop's province, so GST rides with the province's
 * own PST or Quebec's QST. The UK charges its VAT, and an EU shop charges
 * the VAT of the member state it is in — the One Stop Shop and the
 * distance-selling threshold are about goods dispatched across a border,
 * which a counter never does.
 *
 * **A distance sale is taxed where it is going.** Unchanged, and deliberately
 * the other branch of the same function rather than something a caller works
 * out for itself: the two used to be one expression reading the shipping
 * address, and the counter — which has no shipping address — silently fell
 * out of it at zero.
 *
 * **A sale with nothing to post is taxed where the customer is**, and the
 * customer has to be found some other way. This is the third time the same
 * shape has cost money: a place that was never established, so the tax came
 * out zero and nothing complained. VAT on a digital supply to a consumer is
 * due in the consumer's own country in both the EU and the UK, from the first
 * sale — there is no small-seller threshold for a cross-border digital supply
 * — and Canada charges GST/HST on one too. A basket of downloads asks for no
 * delivery address, correctly, so nothing resolved a country and every such
 * sale went out zero-rated with an invoice saying so.
 *
 * What establishes it is what the rules name: the customer's billing address,
 * and the country the request came from. Never one guessed from the other,
 * and never the shop's own country — taxing a download where the seller is
 * happens to be right only when the buyer lives there.
 *
 * `basket.digital` is why this takes a second argument rather than reading the
 * shipping address alone. A service is not a download: a service sold to a
 * consumer at a distance is taxed where the *supplier* is established, not
 * where the buyer is, so sweeping every basket with nothing to post into the
 * customer's own country would fix downloads by breaking services. A
 * service-only basket is left exactly as it was — which is its own instance of
 * the zero this fixes, and is written down rather than legislated here.
 */
export async function placeOfSupply(
  checkout: Pick<
    Checkout,
    | "organizationId"
    | "inPerson"
    | "shippingAddress"
    | "billingAddress"
    | "ipCountry"
  >,
  basket: { digital: boolean },
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<Place> {
  if (checkout.inPerson) return shopPlace(checkout.organizationId, on);

  const posted = cleanCountry(checkout.shippingAddress?.country);
  if (posted) {
    const region = checkout.shippingAddress?.region ?? null;
    return {
      country: posted,
      region,
      basis: "delivery",
      // One item, and it is enough: goods are taxed where they arrive, and
      // where they arrive is not in doubt — it is where the parcel is going.
      evidence: [{ kind: "delivery-address", country: posted, region }],
    };
  }

  const evidence: PlaceEvidence[] = [];
  if (!basket.digital)
    return { country: null, region: null, basis: "none", evidence };

  const declared = cleanCountry(checkout.billingAddress?.country);
  if (declared) {
    evidence.push({
      kind: "billing-address",
      country: declared,
      region: checkout.billingAddress?.region ?? null,
    });
  }
  const seen = cleanCountry(checkout.ipCountry);
  if (seen) evidence.push({ kind: "ip-address", country: seen });

  if (!declared)
    return { country: null, region: null, basis: "none", evidence };
  return {
    country: declared,
    region: checkout.billingAddress?.region ?? null,
    basis: "declared",
    evidence,
  };
}

/**
 * Whether this shop taxes the named country by subdivision.
 *
 * A country is the whole answer for VAT and is not nearly enough for US sales
 * tax, where a digital product is taxable in some states and not in others, or
 * for Canada, where the province decides whether GST rides alone or with a
 * provincial tax beside it. Asked of the shop's own rate table rather than
 * from a list of countries kept here: a shop that has typed rates per state
 * has said that the state matters, and a shop that has not has said it does
 * not. One dropdown more, only where the shop's own figures need it.
 */
async function subdivisionMatters(
  orgId: string,
  country: string,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<boolean> {
  const [row] = await on
    .select({ id: shopTaxRates.id })
    .from(shopTaxRates)
    .where(
      and(
        eq(shopTaxRates.organizationId, orgId),
        eq(shopTaxRates.country, country.toUpperCase()),
        isNotNull(shopTaxRates.region),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Whether this shop charges tax anywhere at all. */
async function chargesTaxSomewhere(
  orgId: string,
  on: Executor = db,
): Promise<boolean> {
  const [any] = await on
    .select({ id: shopTaxRates.id })
    .from(shopTaxRates)
    .where(eq(shopTaxRates.organizationId, orgId))
    .limit(1);
  return any !== undefined;
}

export type Refusal =
  | "unknown"
  | "inactive"
  | "not-started"
  | "expired"
  | "used-up"
  | "too-small"
  | "wrong-items";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  unknown: "that code is not one of ours",
  inactive: "that code is no longer being accepted",
  "not-started": "that code cannot be used yet",
  expired: "that code has expired",
  "used-up": "that code has been used as many times as it can be",
  "too-small": "that code needs a larger order",
  "wrong-items": "that code does not apply to what is in the cart",
};

export interface AppliedDiscount {
  id: string;
  /** Null for a sale, which nobody types. */
  code: string | null;
  kind: string;
  value: number;
}

/**
 * Whether a code may be used, and why not.
 *
 * The reason travels back to the storefront. "That code is not valid" is the
 * least useful sentence in retail: a customer told their order is too small
 * adds something, and a customer told it expired stops trying.
 */
/**
 * Whether anything in the basket is filed under a collection.
 *
 * One function because there are two ways a discount reaches a basket — a
 * code somebody types and a sale that needs none — and the collection scope
 * was written into only the first of them. It answers no for an empty basket
 * and no for a collection that has been deleted underneath the discount:
 * a scope that fails open is a sale coming off the whole shop.
 */
async function basketTouches(
  collectionId: string,
  productIds: string[],
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<boolean> {
  if (productIds.length === 0) return false;
  const [hit] = await on
    .select({ productId: shopProductCollections.productId })
    .from(shopProductCollections)
    .where(
      and(
        eq(shopProductCollections.collectionId, collectionId),
        inArray(shopProductCollections.productId, productIds),
      ),
    )
    .limit(1);
  return hit !== undefined;
}

/**
 * Is a sale's window open on the business's own today?
 *
 * Both ends come from a `type="date"` control, so each is a day somebody picked,
 * stored as midnight UTC because that is how a day is stored. The two checks that
 * used to be here compared those days with `now`:
 *
 *     if (sale.startsAt && sale.startsAt > now) continue;
 *     if (sale.endsAt && sale.endsAt <= now) continue;
 *
 * which got both ends wrong. A sale ending on the 15th stopped at the first
 * second of the 15th, so its last day never happened — and for a shop in New
 * York it stopped at eight in the evening on the 14th. A sale starting on the
 * 10th began at midnight UTC, which is the evening of the 9th there, so it
 * started early. The two faults point in opposite directions, which is why
 * neither was obvious from a till receipt.
 *
 * Days are compared with days, in the timezone on the organization, which is what
 * `dayIn` and `dayOf` are for. **Both ends are inclusive**: a shopkeeper who
 * types "ends 15 October" under a field labelled "Ends" means through the 15th,
 * and the label is the promise.
 *
 * `dates-are-days.test.ts` could not see this, and that is the point of the sweep
 * added beside it: the columns are honestly named `startsAt` and `endsAt`, and
 * comparing a moment with `now` is right for a moment. What was wrong was the day
 * being written into them.
 */
function windowOpen(
  startsAt: Date | null,
  endsAt: Date | null,
  today: Date,
): boolean {
  if (startsAt && dayOf(startsAt) > today) return false;
  if (endsAt && dayOf(endsAt) < today) return false;
  return true;
}

/**
 * The sales running right now, without anybody typing anything.
 *
 * One applies, not all of them: two sales stacking is a shop that cannot
 * explain its own prices, and the best one for this basket is the one a
 * shopper would have picked anyway. A code can still be used on top, and comes
 * off what is left after the sale.
 */
export async function runningSale(
  orgId: string,
  subtotalCents: number,
  productIds: string[],
  now = new Date(),
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<AppliedDiscount | null> {
  const rows = await on
    .select()
    .from(shopDiscounts)
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        isNull(shopDiscounts.code),
        eq(shopDiscounts.active, true),
      ),
    );

  let best: AppliedDiscount | null = null;
  let bestWorth = 0;
  // One lookup for the whole loop: the business's today, not the server's.
  const today = dayIn(now, await timezoneFor(orgId));

  for (const sale of rows) {
    if (!windowOpen(sale.startsAt, sale.endsAt, today)) continue;
    if (subtotalCents < sale.minSubtotalCents) continue;
    if (sale.productId && !productIds.includes(sale.productId)) continue;
    // The scope a code has honoured since it was fixed. This path never read
    // it, so a sale on one collection came off every basket in the shop.
    if (
      sale.collectionId &&
      !(await basketTouches(sale.collectionId, productIds, on))
    ) {
      continue;
    }
    if (
      sale.maxRedemptions !== null &&
      sale.redemptions >= sale.maxRedemptions
    ) {
      continue;
    }

    const worth = discountAmount(sale, subtotalCents, 0);
    const total = worth.onItems + worth.onShipping;
    if (total > bestWorth || (best === null && total >= 0)) {
      bestWorth = total;
      best = {
        id: sale.id,
        code: null,
        kind: sale.kind,
        value: sale.value,
      };
    }
  }
  return best;
}

export async function applyCode(
  orgId: string,
  rawCode: string,
  subtotalCents: number,
  productIds: string[],
  now = new Date(),
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<AppliedDiscount | { refused: Refusal }> {
  const code = rawCode.trim().toUpperCase().replace(/\s+/g, "");
  if (!code) return { refused: "unknown" };

  const [discount] = await on
    .select()
    .from(shopDiscounts)
    .where(
      and(
        eq(shopDiscounts.organizationId, orgId),
        eq(shopDiscounts.code, code),
      ),
    )
    .limit(1);
  if (!discount) return { refused: "unknown" };
  if (!discount.active) return { refused: "inactive" };
  const today = dayIn(now, await timezoneFor(orgId));
  if (discount.startsAt && dayOf(discount.startsAt) > today) {
    return { refused: "not-started" };
  }
  if (discount.endsAt && dayOf(discount.endsAt) < today) {
    return { refused: "expired" };
  }
  if (
    discount.maxRedemptions !== null &&
    discount.redemptions >= discount.maxRedemptions
  ) {
    return { refused: "used-up" };
  }
  if (subtotalCents < discount.minSubtotalCents) {
    return { refused: "too-small" };
  }
  if (discount.productId && !productIds.includes(discount.productId)) {
    return { refused: "wrong-items" };
  }

  /*
   * A discount scoped to a collection.
   *
   * The column was read when the discount was saved and never read again, so
   * "20% off the Summer collection" came off the whole basket — the scope was
   * stored, shown back, and silently ignored at the till. The one product
   * scope above was honoured, which is what made the omission easy to miss.
   */
  if (
    discount.collectionId &&
    !(await basketTouches(discount.collectionId, productIds, on))
  ) {
    return { refused: "wrong-items" };
  }

  return {
    id: discount.id,
    code: discount.code,
    kind: discount.kind,
    value: discount.value,
  };
}

export interface CheckoutLineView {
  id: string;
  variantId: string;
  productId: string;
  name: string;
  sku: string | null;
  quantity: number;
  /** The catalogue price plus whatever the choices on this line add. */
  unitPriceCents: number;
  /** What the choices add, per one, already inside `unitPriceCents`. */
  surchargeCents: number;
  /** How this one was asked for, so a caller can find its own line again. */
  variationKey: string;
  /** Millionths: 88,750 is 8.875%. */
  taxRatePpm: number;
  /** What one of these weighs, for the shipping rates that care. */
  weightGrams: number;
  /** Whether this many can still be had. */
  available: boolean;
  /** Bought before it exists, with the date the buyer was given. */
  preorder: boolean;
  preorderNote: string | null;
  imageId: string | null;
}

export interface CheckoutView {
  token: string;
  currency: string;
  email: string | null;
  lines: CheckoutLineView[];
  totals: OrderTotals;
  /** The wording a mandatory service charge was disclosed with, if any. */
  serviceChargeNote: string | null;
  shipping: {
    chosen: string | null;
    options: {
      id: string;
      name: string;
      priceCents: number;
      minDeliveryDays: number | null;
      maxDeliveryDays: number | null;
      kind: string;
    }[];
  };
  /** Null code means a sale, which nobody typed. */
  discount: { code: string | null; amountCents: number } | null;
  /**
   * Whether the line prices already contain the tax.
   *
   * A storefront cannot draw a correct summary without it: in a gross-quoting
   * shop a Tax row underneath prices that already include it adds the tax
   * twice, which is what this module's own cart page did. Part of the view
   * for the same reason `ready` and `problems` are — so nobody has to
   * reimplement the rule and get it wrong.
   */
  pricesIncludeTax: boolean;
  shippingAddress: Address | null;
  billingAddress: Address | null;
  /**
   * Whether this basket has to be going somewhere.
   *
   * True when something in it is physical and it is not being handed over a
   * counter. Read off the products rather than off what the shopper has
   * already entered — the version that asked whether delivery rates had been
   * found for the address needed the address before it would ask for one.
   */
  needsAddress: boolean;
  /**
   * Whether this basket has to say which country the customer is in.
   *
   * True for a basket with nothing to post, in a shop that charges tax
   * somewhere. `needsRegion` is the second question, and only where the
   * shop's own rates for that country are written per subdivision — a US
   * state decides whether a download is taxed at all, and a country cannot
   * say which state.
   */
  needsCountry: boolean;
  needsRegion: boolean;
  /**
   * Where this basket is taxed, and what put it there.
   *
   * On the view so a storefront, a till and a test can all see the answer the
   * money was worked out from. A zero next to a place and a basis is a
   * deliberate zero — the shop has no rate for that state — and a zero next
   * to `basis: "none"` is the bug this exists to make impossible.
   */
  place: Place;
  /** Whether this basket could be paid for as it stands. */
  ready: boolean;
  problems: string[];
}

/**
 * The whole basket, priced.
 *
 * Everything a storefront needs to draw a cart and a checkout page, computed
 * on every read. `ready` and `problems` are here so a storefront never has to
 * reimplement the rules — and so a shop and a payment attempt agree about
 * whether an order can be placed.
 */
export async function viewCheckout(
  checkout: Checkout,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<CheckoutView | null> {
  const orgId = checkout.organizationId;
  const settings = await settingsFor(orgId, on);

  const lineRows = await on
    .select()
    .from(shopCheckoutLines)
    .where(eq(shopCheckoutLines.checkoutId, checkout.id));

  /*
   * Only the variants still on sale.
   *
   * Adding to a basket asked whether a variant was switched on, and reading
   * the basket back did not, so one switched off afterwards stayed in the
   * basket — and on an open till ticket — priced and sold. Left out here, its
   * line drops out the way an unpublished product's does.
   */
  const variants = lineRows.length
    ? await on
        .select()
        .from(shopVariants)
        .where(
          and(
            inArray(
              shopVariants.id,
              lineRows.map((l) => l.variantId),
            ),
            eq(shopVariants.active, true),
          ),
        )
    : [];
  const products = variants.length
    ? await on
        .select()
        .from(shopProducts)
        .where(
          inArray(
            shopProducts.id,
            variants.map((v) => v.productId),
          ),
        )
    : [];

  /**
   * What is in the basket, before anything is priced from it.
   *
   * Both questions are answered by the products themselves and owe nothing to
   * what the shopper has typed: whether anything has to be carried to an
   * address, and whether anything is a download. The second decides whether
   * the customer's own country has to be established — see `placeOfSupply` —
   * and it has to be known before the place is, because every line's rate is
   * read from the place.
   */
  const kinds = lineRows.map((line) => {
    const variant = variants.find((v) => v.id === line.variantId);
    const product = variant
      ? products.find((p) => p.id === variant.productId)
      : undefined;
    return product?.status === "published" ? product.kind : null;
  });
  const anythingPosted = kinds.includes("physical");
  const anythingDigital = kinds.includes("digital");

  // Two different questions, and conflating them is the bug this function
  // shipped with. `place` is where the sale is taxed; `shipTo` is where the
  // parcel goes. A counter sale has the first and not the second — nothing is
  // being posted anywhere — and reading delivery options for the shop's own
  // country would offer a customer standing at the till a choice of couriers.
  const place = await placeOfSupply(checkout, { digital: anythingDigital }, on);
  const shipTo = checkout.inPerson
    ? null
    : (checkout.shippingAddress?.country ?? null);

  // One query for the whole basket. A basket is read on every page of the
  // checkout, and stock is a sum across locations now rather than a column.
  const free = await freeToSellFor(
    variants.map((v) => v.id),
    on,
  );

  // The business's day, for a presale's last one; once for the basket.
  const now = new Date();
  const today = dayIn(now, await timezoneFor(checkout.organizationId, on));

  const lines: CheckoutLineView[] = [];
  for (const line of lineRows) {
    const variant = variants.find((v) => v.id === line.variantId);
    const product = variant
      ? products.find((p) => p.id === variant.productId)
      : undefined;
    // A line whose product was deleted or unpublished under it: dropped from
    // the view rather than priced, so nobody pays for something the shop no
    // longer sells.
    if (!variant || !product || product.status !== "published") continue;

    const { priceCents } = await priceIn(
      variant,
      checkout.currency,
      // The counter and the website are priced differently on purpose: a
      // noon-to-four offer is usually a premises offer, and the checkout
      // already knows which it is.
      {
        organizationId: checkout.organizationId,
        channel: checkout.inPerson ? "till" : "online",
        ordinaryCents: line.basePriceCents ?? undefined,
      },
      on,
    );
    lines.push({
      id: line.id,
      variantId: variant.id,
      productId: product.id,
      name: variant.name ? `${product.name} — ${variant.name}` : product.name,
      sku: variant.sku,
      quantity: line.quantity,
      /*
       * The choices are part of what this costs.
       *
       * They were not, and nothing noticed for a while: the till showed
       * "Oat +0.50", charged 3.20, and the shop was giving oat milk away. The
       * surcharge is kept beside the price as well as added to it, so a
       * receipt can still show the two separately.
       */
      unitPriceCents: priceCents + line.surchargeCents,
      surchargeCents: line.surchargeCents,
      variationKey: line.variationKey,
      taxRatePpm: await taxRateFor(
        checkout.organizationId,
        product.taxClassId,
        place,
        on,
      ),
      weightGrams: variant.weightGrams ?? product.weightGrams ?? 0,
      // One answer to "can this be bought", shared with the add-to-basket
      // path and with placing the order. Three answers is how something
      // oversells between one and the next.
      available: canBuy(
        variant,
        line.quantity,
        variant.trackStock ? (free.get(variant.id)?.available ?? null) : null,
        now,
        today,
      ).ok,
      preorder: onPreorder(variant, now, today),
      preorderNote: onPreorder(variant, now, today)
        ? variant.preorderNote
        : null,
      imageId: null,
    });
  }

  const subtotalRaw = lines.reduce(
    (sum, l) => sum + l.quantity * l.unitPriceCents,
    0,
  );
  const weightGrams = lines.reduce(
    (sum, l) => sum + l.quantity * l.weightGrams,
    0,
  );

  // Delivery options for where this is going. No address yet means no
  // options — a price that does not know the destination is a guess.
  const zone = shipTo
    ? await zoneFor(checkout.organizationId, shipTo, on)
    : null;
  const rates = zone
    ? await on
        .select()
        .from(shopShippingRates)
        .where(eq(shopShippingRates.zoneId, zone.id))
        .orderBy(asc(shopShippingRates.position))
    : [];
  const options = ratesFor(rates, { weightGrams, subtotalCents: subtotalRaw });
  const chosen = options.find((r) => r.id === checkout.shippingRateId) ?? null;

  /*
   * The code is checked again here, not merely read back.
   *
   * Everything that made it valid when it was typed — the end date, the
   * switch, the redemption cap, the minimum spend, what it applies to — was
   * checked once by `applyCode` and then never again, while the basket that
   * carries it lives for days. So a weekend code applied on Sunday was still
   * taking money off on Wednesday, a code the business switched off went on
   * working for everyone already holding it, and the last redemption of a
   * capped code could be claimed by all of them at once. This is also what
   * `placeOrder` prices the order from, so it was the order's own total, not
   * a stale figure on a screen.
   */
  const rechecked = checkout.discountCode
    ? await applyCode(
        checkout.organizationId,
        checkout.discountCode,
        subtotalRaw,
        lines.map((l) => l.productId),
        // `now` keeps its default; the connection is the argument after it.
        undefined,
        on,
      )
    : null;
  const discount = rechecked && !("refused" in rechecked) ? rechecked : null;

  // The chosen option comes back from `ratesFor` as the narrow shape that
  // function needs; the tax class is on the row it came from.
  const chosenRate = chosen
    ? (rates.find((r) => r.id === chosen.id) ?? null)
    : null;
  const shippingTaxRate = chosenRate
    ? await taxRateFor(
        checkout.organizationId,
        chosenRate.taxClassId,
        place,
        on,
      )
    : 0;

  /*
   * A sale applies to whoever turns up; a code is typed on top of it and comes
   * off what is left. Both, in that order, because a shopper who sees 20% off
   * and then enters a code expects the code to be worth something.
   */
  const sale = await runningSale(
    checkout.organizationId,
    lines.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0),
    lines.map((l) => l.productId),
    // `now` keeps its default; the connection is the argument after it.
    undefined,
    on,
  );

  /*
   * The charge this bill carries, from what was snapshotted onto it.
   *
   * Read off the checkout rather than the settings, because the settings can
   * change between the charge being applied and the bill being paid — and what
   * a customer was charged has to stay what they were told.
   *
   * Taxed at the shop's default class. A service charge is not an item with a
   * class of its own, and in the markets that tax it, it is taxed the way
   * services are: at the ordinary rate.
   */
  const serviceChargeRate =
    checkout.serviceChargeBp && checkout.serviceChargeBp > 0
      ? await taxRateFor(checkout.organizationId, null, place, on)
      : 0;

  const totals = orderTotals({
    lines: lines.map((l) => ({
      quantity: l.quantity,
      unitPriceCents: l.unitPriceCents,
      taxRatePpm: l.taxRatePpm,
    })),
    pricesIncludeTax: settings.pricesIncludeTax,
    shipping: chosen
      ? { priceCents: chosen.priceCents, taxRatePpm: shippingTaxRate }
      : undefined,
    discounts: [
      ...(sale ? [{ kind: sale.kind, value: sale.value }] : []),
      ...(discount ? [{ kind: discount.kind, value: discount.value }] : []),
    ],
    ...(checkout.serviceChargeBp && checkout.serviceChargeBp > 0
      ? {
          serviceCharge: {
            bp: checkout.serviceChargeBp,
            taxRatePpm: serviceChargeRate,
          },
        }
      : {}),
  });

  const problems: string[] = [];
  if (lines.length === 0) problems.push("the cart is empty");
  if (lines.some((l) => !l.available)) {
    problems.push("something in the cart is no longer available");
  }
  // Not for a sale handed over at a counter: there is nowhere to send a
  // receipt to and nothing for the buyer to come back and find.
  if (!checkout.email && !checkout.inPerson) {
    problems.push("an email address is needed");
  }
  /*
   * Everything below turns on the shop charging tax somewhere at all. A
   * business with no rates configured is below a threshold or outside a
   * regime, there is nothing for it to get wrong, and a country dropdown in
   * front of a £15 download would be friction bought with nothing.
   */
  const taxed = lines.length > 0 && (await chargesTaxSomewhere(orgId, on));

  /*
   * A counter that does not know which country it is standing in.
   *
   * Said out loud and the sale refused, because the alternative is what this
   * used to do: charge nothing, ring it through, and leave a business to find
   * at the end of the quarter that a whole till's worth of sales carry no VAT.
   */
  if (checkout.inPerson && !place.country && taxed) {
    problems.push(COUNTER_NO_ADDRESS);
  }
  /*
   * Only what needs delivering needs an address — decided by what is in the
   * basket, not by what the shopper has already told us.
   *
   * This read `rates.length > 0`, and `rates` are the rates for the zone
   * covering the address. So the question "do we need an address" could only
   * be answered yes once there already was one: no address, no zone, no
   * rates, nothing needed, no address block drawn, and the payment went
   * through. A parcel with nowhere to go, and — because tax follows the
   * destination on anything posted — no tax on it either.
   *
   * A product's kind is the answer and always was. Physical is posted;
   * digital and service are not, and asking a buyer of a download for their
   * street is six fields of friction for nothing. A counter sale is handed
   * over where it stands, so nothing is posted there whatever it is.
   */
  const needsDelivery = !checkout.inPerson && anythingPosted;
  if (!checkout.shippingAddress?.country && needsDelivery) {
    problems.push("a delivery address is needed before this can be paid for");
  }
  /*
   * And a basket with nothing to post still has a customer somewhere.
   *
   * This is the gap the address rule above left behind, and it cost real tax:
   * no parcel, so no address asked for, so no place resolved, so no tax — on
   * a supply that is taxable in the customer's own country in the EU and the
   * UK from the very first sale. One dropdown, not six fields: a digital sale
   * needs less than a parcel and more than nothing.
   *
   * Asked on the first draw of the page, off what is in the basket, for the
   * same reason the delivery block is — a question that can only be asked
   * once it has been answered is a question nobody is ever asked.
   */
  const needsCountry =
    !checkout.inPerson && !anythingPosted && anythingDigital && taxed;
  const needsRegion =
    taxed &&
    place.basis === "declared" &&
    place.country !== null &&
    (await subdivisionMatters(orgId, place.country, on));

  if (needsCountry && !place.country) {
    problems.push(
      "the country you are in is needed before this can be paid for",
    );
  }
  /*
   * A place typed rather than chosen, and a rate that quietly did not match.
   *
   * The fourth silent zero of the same week, and the last one of its shape:
   * a rate is looked up by country and subdivision, the subdivision arrived as
   * free text, and "New York" against a rate recorded as "NY" matched nothing,
   * fell through to a country-wide rate that did not exist, and charged the
   * customer nothing. Nothing complained, because a lookup that finds no row
   * returns zero and zero is a real answer in plenty of places.
   *
   * So it is made impossible first and loud second: `cleanAddress` turns what
   * was written into the code the rate is under, the storefront offers a list
   * rather than a box, and anything that is still not a state or province is
   * said out loud here. Only where the shop taxes that country by subdivision
   * — elsewhere the region is an address line and cannot change a rate, and
   * refusing over it would be friction bought with nothing.
   */
  if (taxed && place.country && place.basis !== "none") {
    const bySubdivision = await subdivisionMatters(orgId, place.country, on);
    const known = subdivisionCode(place.country, place.region);
    if (bySubdivision && place.region && !known) {
      problems.push(
        `"${place.region}" is not a state or province we recognize, so the tax cannot be worked out`,
      );
    } else if (bySubdivision && !place.region) {
      problems.push(
        checkout.inPerson
          ? COUNTER_PLACE_UNKNOWN
          : "the state or province you are in is needed before this can be paid for",
      );
    }
  }
  /*
   * Two items of evidence that name different countries establish neither.
   *
   * The rule is to go back to the customer rather than to pick the one that
   * suits: a German billing address against a Spanish connection is a
   * question, and answering it by charging Spanish VAT because the header was
   * easier to read is the kind of decision that is only ever found later.
   * Once they have stood by their answer it is theirs, and both items are
   * kept on the order so the choice can be shown years afterwards.
   */
  if (needsCountry && contradicted(place) && !checkout.placeConfirmed) {
    problems.push(
      "the country you chose is not the one you appear to be connecting from, so it needs confirming",
    );
  }
  if (options.length > 0 && !chosen) {
    problems.push("a delivery option must be chosen");
  } else if (needsDelivery && checkout.shippingRateId && !chosen) {
    /*
     * Chosen, then taken away, with nothing left in its place.
     *
     * A rate deleted under a basket left no option to choose, so nothing was
     * missing and the parcel went out for nothing — to a country the shop may
     * just have stopped delivering to.
     */
    problems.push("the delivery option you chose is no longer offered");
  }

  return {
    token: checkout.token,
    currency: checkout.currency,
    email: checkout.email,
    lines,
    totals,
    /*
     * The wording a mandatory charge was disclosed with.
     *
     * On the view rather than only in the database, because a till has to print
     * it on the bill and a receipt reprinted next year has to say what this
     * customer was told. In at least one of our markets the charge is lawful
     * only once disclosed, which makes the words part of the sale.
     */
    serviceChargeNote: checkout.serviceChargeNote ?? null,
    shipping: {
      chosen: chosen?.id ?? null,
      options: options.map((r) => {
        const rate = rates.find((row) => row.id === r.id);
        return {
          id: r.id,
          name: rate?.name ?? "Delivery",
          priceCents: r.priceCents,
          minDeliveryDays: rate?.minDeliveryDays ?? null,
          maxDeliveryDays: rate?.maxDeliveryDays ?? null,
          kind: r.kind,
        };
      }),
    },
    /*
     * One line on the receipt, whatever made it. When a sale and a code both
     * apply the amount is both of them — because that is what the shopper is
     * being taken off — and the code is named when there was one. Reporting
     * only the code's share would leave a total that does not add up on
     * screen, which is worse than a label that is slightly coarse.
     */
    discount:
      totals.discountCents > 0
        ? { code: discount?.code ?? null, amountCents: totals.discountCents }
        : null,
    pricesIncludeTax: settings.pricesIncludeTax,
    needsAddress: needsDelivery,
    needsCountry,
    needsRegion,
    place,
    shippingAddress: checkout.shippingAddress ?? null,
    billingAddress: checkout.billingAddress ?? null,
    ready: problems.length === 0,
    problems,
  };
}

/** The zone covering a country, or the default one. */
export async function zoneFor(
  orgId: string,
  country: string,
  on: Executor = db,
) {
  const zones = await on
    .select()
    .from(shopShippingZones)
    .where(eq(shopShippingZones.organizationId, orgId));
  const upper = country.toUpperCase();
  return (
    zones.find((z) => z.countries.includes(upper)) ??
    zones.find((z) => z.isDefault) ??
    null
  );
}

/** Opens a basket. */
export async function createCheckout(
  orgId: string,
  input: {
    email?: string | null;
    origin?: string | null;
    currency?: string;
    /** Handed over at a counter. Set by the till, never by a storefront. */
    inPerson?: boolean;
    /**
     * A rehearsal: a till in sandbox, learning itself before going live.
     *
     * Set by the till and by nothing else. A storefront has no sandbox, and a
     * processor's test keys are a different fact — see the column.
     */
    rehearsal?: boolean;
    /**
     * Where the request came from, per the proxy in front of us.
     *
     * Kept from the moment the basket opens rather than read at payment: it
     * is one of the two things that place a customer for a digital sale, and
     * by the time somebody is paying they may be on a different network.
     */
    ipCountry?: string | null;
  },
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<Checkout> {
  const settings = await settingsFor(orgId, on);
  const [made] = await on
    .insert(shopCheckouts)
    .values({
      organizationId: orgId,
      token: newToken(),
      email: input.email?.trim() || null,
      origin: input.origin ?? null,
      inPerson: input.inPerson === true,
      rehearsal: input.rehearsal === true,
      ipCountry: cleanCountry(input.ipCountry),
      currency: (input.currency ?? settings.currency).toUpperCase(),
    })
    .returning();
  if (!made) throw new Error("checkout insert returned no row");
  return made;
}

/** A basket by its token, if it has not already been paid for. */
export async function checkoutByToken(
  orgId: string,
  token: string,
): Promise<Checkout | null> {
  const [row] = await db
    .select()
    .from(shopCheckouts)
    .where(
      and(
        eq(shopCheckouts.organizationId, orgId),
        eq(shopCheckouts.token, token),
        // A completed checkout is an order now. Reopening one would let
        // somebody edit what they already paid for.
        isNull(shopCheckouts.completedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Puts something in the basket, or changes how many.
 *
 * Quantity zero removes the line, because that is what a customer means when
 * they set the number to nothing.
 */
/**
 * Put a mandatory service charge on this bill, or take it off.
 *
 * **A rate and some words, never an amount.** Only this side knows what the
 * goods come to after a discount, and that is what the charge is a percentage
 * of — a table given ten per cent off should be charged service on what they
 * actually pay for their food. The till decides *whether* a charge applies,
 * because the policy and the party size are its business; the base is ours.
 *
 * The words are stored with the rate because in at least one of our markets a
 * required charge is lawful only once it has been clearly disclosed, so what
 * the customer was told is part of the record of the sale rather than a setting
 * that can change afterwards.
 *
 * `null` takes it off, which is what a manager does when a table complains.
 */
export async function setServiceCharge(
  checkout: Pick<Checkout, "id" | "organizationId">,
  charge: { bp: number; note: string } | null,
  on: Executor = db,
): Promise<{ ok: true } | { error: string }> {
  if (charge) {
    if (!Number.isInteger(charge.bp) || charge.bp <= 0 || charge.bp > 10_000) {
      return { error: "a service charge is between 0 and 100 per cent" };
    }
    if (!charge.note.trim()) {
      return { error: "a service charge needs the wording that was disclosed" };
    }
  }

  await on
    .update(shopCheckouts)
    .set({
      serviceChargeBp: charge?.bp ?? null,
      serviceChargeNote: charge?.note.trim() ?? null,
    })
    .where(eq(shopCheckouts.id, checkout.id));
  return { ok: true };
}

/**
 * How many people this bill is for.
 *
 * Kept apart from the charge because it is a fact about the table rather than a
 * decision about money, and because an automatic gratuity disclosed for
 * "parties of six or more" has to be able to ask. Null is nobody counted, which
 * is every counter sale and is deliberately not a large party.
 */
export async function setGuests(
  checkout: Pick<Checkout, "id">,
  guests: number | null,
  on: Executor = db,
): Promise<void> {
  await on
    .update(shopCheckouts)
    .set({
      guests:
        guests !== null && Number.isInteger(guests) && guests > 0
          ? guests
          : null,
    })
    .where(eq(shopCheckouts.id, checkout.id));
}

export async function setLine(
  checkout: Checkout,
  variantId: string,
  quantity: number,
  /**
   * How this one was asked for, when that matters.
   *
   * A website never passes it: two of a mug are two of a mug. A till does —
   * a flat white with oat milk and a flat white without are the same variant
   * made two different ways, at two different prices, for two different
   * people.
   */
  variation: {
    key?: string;
    surchargeCents?: number;
    /** The price of one in place of the catalogue's. See `basePriceCents`. */
    priceCents?: number | null;
  } = {},
): Promise<
  // `available` is only ever present on a refusal for want of stock, and only
  // for a caller that has a reason to know it. See `canBuy`.
  { ok: true } | { error: string; available?: number }
> {
  const variationKey = variation.key ?? "";
  const surchargeCents = Math.max(0, Math.trunc(variation.surchargeCents ?? 0));
  const basePriceCents =
    variation.priceCents === undefined || variation.priceCents === null
      ? null
      : Math.max(0, Math.trunc(variation.priceCents));
  const [variant] = await db
    .select()
    .from(shopVariants)
    .where(
      and(
        eq(shopVariants.id, variantId),
        eq(shopVariants.organizationId, checkout.organizationId),
        eq(shopVariants.active, true),
      ),
    )
    .limit(1);
  if (!variant) return { error: "that is not for sale" };

  const [product] = await db
    .select()
    .from(shopProducts)
    .where(eq(shopProducts.id, variant.productId))
    .limit(1);
  if (!product || product.status !== "published") {
    return { error: "that is not for sale" };
  }

  /**
   * Bought somewhere else, so not bought here.
   *
   * A product with its own checkout is paid for elsewhere. Letting one into
   * a basket would take the money twice and leave two records disagreeing
   * about what was sold.
   */
  if (boughtElsewhere(product)) {
    return { error: "that is bought elsewhere" };
  }

  if (quantity <= 0) {
    await db
      .delete(shopCheckoutLines)
      .where(
        and(
          eq(shopCheckoutLines.checkoutId, checkout.id),
          eq(shopCheckoutLines.variantId, variantId),
          eq(shopCheckoutLines.variationKey, variationKey),
        ),
      );
    await touch(checkout.id);
    return { ok: true };
  }

  const wanted = Math.min(quantity, 999);
  const allowed = canBuy(
    variant,
    wanted,
    variant.trackStock ? freeOrNull(await freeToSell(variantId)) : null,
    new Date(),
    dayIn(new Date(), await timezoneFor(checkout.organizationId)),
  );
  if (!allowed.ok) {
    return { error: allowed.reason, available: allowed.available };
  }

  await db
    .insert(shopCheckoutLines)
    .values({
      checkoutId: checkout.id,
      variantId,
      quantity: wanted,
      variationKey,
      surchargeCents,
      basePriceCents,
    })
    .onConflictDoUpdate({
      target: [
        shopCheckoutLines.checkoutId,
        shopCheckoutLines.variantId,
        shopCheckoutLines.variationKey,
      ],
      // Set rather than added: a storefront that retries a request must not
      // put two of something in the basket.
      //
      // And only what was said. A caller changing the quantity — the till
      // voiding one of two — says nothing about the price, and writing the
      // defaults here charged the oat milk on the first coffee and not on the
      // one left behind, and put a takeaway price back to the catalogue's.
      set: {
        quantity: wanted,
        ...(variation.surchargeCents === undefined ? {} : { surchargeCents }),
        ...(variation.priceCents === undefined ? {} : { basePriceCents }),
      },
    });
  await touch(checkout.id);
  return { ok: true };
}

async function touch(id: string): Promise<void> {
  await db
    .update(shopCheckouts)
    .set({ updatedAt: new Date() })
    .where(eq(shopCheckouts.id, id));
}

/** An address as typed, kept to the fields an address has. */
export function cleanAddress(input: unknown): Address | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const take = (key: string, max = 120) => {
    const value = raw[key];
    // `String({})` is "[object Object]", which a parcel cannot be sent to.
    // And a number or a flag is not an address either: text, or nothing.
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new PlaceFieldError(key);
    }
    return (value ?? "").trim().slice(0, max) || undefined;
  };

  const place = normalisePlace(raw.country, raw.region);
  const address: Address = {
    name: take("name"),
    company: take("company"),
    line1: take("line1"),
    line2: take("line2"),
    city: take("city"),
    /*
     * "New York" becomes "NY" on the way in, because the rate is recorded
     * under the code and a lookup that misses returns no rate rather than a
     * loud error. Anything that is not a state or province at all is kept as
     * written and refused upstream — a value silently dropped here would be a
     * customer looking at an empty box wondering what they did wrong.
     */
    region: place.region ?? undefined,
    postalCode: take("postalCode", 20),
    country: place.country ?? undefined,
    phone: take("phone", 30),
  };
  return Object.values(address).some(Boolean) ? address : null;
}

/**
 * What the shop charges to deliver an order, and what that costs in tax.
 *
 * Exported for the order side: when a checkout becomes an order the numbers
 * are recomputed here rather than trusted from the last view, because the last
 * view was rendered in a browser some minutes ago.
 */
export async function shippingFor(
  orgId: string,
  rateId: string | null,
  place: { country?: string | null; region?: string | null },
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<{
  name: string | null;
  priceCents: number;
  taxCents: number;
} | null> {
  if (!rateId) return null;
  const [rate] = await on
    .select()
    .from(shopShippingRates)
    .where(
      and(
        eq(shopShippingRates.id, rateId),
        eq(shopShippingRates.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!rate) return null;

  const settings = await settingsFor(orgId, on);
  const ratePpm = await taxRateFor(orgId, rate.taxClassId, place, on);
  return {
    name: rate.name,
    priceCents: rate.priceCents,
    taxCents: taxOf(rate.priceCents, ratePpm, settings.pricesIncludeTax),
  };
}

/** Baskets nobody came back to, so their stock is not held for ever. */
export async function staleCheckouts(
  orgId: string,
  olderThanHours = 24,
): Promise<Checkout[]> {
  const cutoff = new Date(Date.now() - olderThanHours * 3600_000);
  return db
    .select()
    .from(shopCheckouts)
    .where(
      and(
        eq(shopCheckouts.organizationId, orgId),
        isNull(shopCheckouts.completedAt),
        lt(shopCheckouts.updatedAt, cutoff),
      ),
    );
}
