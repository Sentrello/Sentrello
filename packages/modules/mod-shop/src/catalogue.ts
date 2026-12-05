import { and, asc, db, eq, inArray, sql } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { timezoneFor } from "@sentrello/db/timezone";
import type { Executor } from "./executor";
import { allocate, release } from "./inventory";
import { onPreorder } from "./preorder";
import { windowedPrices } from "./price-windows";
import { takeComponents } from "./recipes";
import {
  shopOptions,
  shopOptionValues,
  shopProducts,
  shopVariantPrices,
  shopVariants,
  shopVariantValues,
} from "./schema";

/**
 * Reading a catalogue, and the arithmetic around it.
 *
 * Everything here is about a *variant*, because a variant is what is bought.
 * A product is a page; a variant is a price, a weight and a number in stock.
 * The reference draws that line hard and it is the right line: the alternative is a
 * price on the product that six variants each quietly disagree with.
 */

export type Variant = typeof shopVariants.$inferSelect;
export type Product = typeof shopProducts.$inferSelect;

export interface OptionWithValues {
  id: string;
  name: string;
  position: number;
  values: { id: string; value: string; position: number }[];
}

export interface VariantView extends Variant {
  /** The option values that make this combination, for a picker. */
  optionValueIds: string[];
}

export interface ProductCatalogue {
  options: OptionWithValues[];
  variants: VariantView[];
}

/** Options and variants for a set of products, in one pass rather than n. */
export async function catalogueFor(
  productIds: string[],
): Promise<Map<string, ProductCatalogue>> {
  const out = new Map<string, ProductCatalogue>();
  if (productIds.length === 0) return out;

  const [options, variants] = await Promise.all([
    db
      .select()
      .from(shopOptions)
      .where(inArray(shopOptions.productId, productIds))
      .orderBy(asc(shopOptions.position)),
    db
      .select()
      .from(shopVariants)
      .where(inArray(shopVariants.productId, productIds))
      .orderBy(asc(shopVariants.position)),
  ]);

  const values = options.length
    ? await db
        .select()
        .from(shopOptionValues)
        .where(
          inArray(
            shopOptionValues.optionId,
            options.map((o) => o.id),
          ),
        )
        .orderBy(asc(shopOptionValues.position))
    : [];

  const links = variants.length
    ? await db
        .select()
        .from(shopVariantValues)
        .where(
          inArray(
            shopVariantValues.variantId,
            variants.map((v) => v.id),
          ),
        )
    : [];

  for (const id of productIds) out.set(id, { options: [], variants: [] });

  for (const option of options) {
    out.get(option.productId)?.options.push({
      id: option.id,
      name: option.name,
      position: option.position,
      values: values
        .filter((v) => v.optionId === option.id)
        .map((v) => ({ id: v.id, value: v.value, position: v.position })),
    });
  }

  for (const variant of variants) {
    out.get(variant.productId)?.variants.push({
      ...variant,
      optionValueIds: links
        .filter((l) => l.variantId === variant.id)
        .map((l) => l.optionValueId),
    });
  }

  return out;
}

/**
 * What a variant costs in a currency.
 *
 * A price set for that currency wins; otherwise the variant's own price does.
 * Deliberately no conversion — a business selling in dollars and euros sets
 * both, because a price that moves with an exchange rate is a price nobody can
 * put on a price list, and rounding one into €18.37 looks like a mistake.
 */
export async function priceIn(
  variant: Pick<Variant, "id" | "priceCents" | "compareAtCents">,
  currency: string | null,
  /**
   * Who is asking and when, so a price that is only on for part of the week can
   * be one.
   *
   * Required, with no default, for the reason the origin rule's `kind` is: a
   * default here would be one caller's answer silently given to every other,
   * and the ones that differ are the ones that matter — the counter has a happy
   * hour on and the website usually does not.
   *
   * `when` is the moment to price at, and it is a parameter rather than
   * `new Date()` buried below so that a test can stand at half past three on a
   * Wednesday without waiting for one.
   */
  at: {
    organizationId: string;
    channel: "till" | "online";
    when?: Date;
    /**
     * A price this sale has in place of the variant's own: the till's price
     * for one way of selling, a takeaway coffee dearer or cheaper than the one
     * drunk in. It stands where the ordinary price stands, so a window that is
     * on still beats it, and it is in the till's own currency.
     */
    ordinaryCents?: number;
  },
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<{ priceCents: number; compareAtCents: number | null }> {
  if (!currency) {
    return {
      priceCents: variant.priceCents,
      compareAtCents: variant.compareAtCents,
    };
  }

  const [set] = await on
    .select()
    .from(shopVariantPrices)
    .where(
      and(
        eq(shopVariantPrices.variantId, variant.id),
        eq(shopVariantPrices.currency, currency.toUpperCase()),
      ),
    )
    .limit(1);

  /*
   * A windowed price beats the ordinary one, and only while it is on.
   *
   * After the per-currency override rather than instead of it: a window names a
   * price in a currency, and what it replaces is whatever that currency would
   * otherwise have charged.
   *
   * `compareAtCents` is left as it was on purpose. It is the "was" price a
   * shopper sees struck through, and the thing a happy hour should strike
   * through is the ordinary price — not an older sale price, and not nothing.
   */
  const windowed = (
    await windowedPrices(
      at.organizationId,
      [variant.id],
      currency,
      at.channel,
      at.when,
      on,
    )
  ).get(variant.id);
  if (windowed) {
    // What the window undercuts, which is what a shopper should see struck
    // through: the ordinary price in this currency, not an older sale price.
    const ordinary =
      at.ordinaryCents ?? (set ? set.priceCents : variant.priceCents);
    return { priceCents: windowed.priceCents, compareAtCents: ordinary };
  }

  if (at.ordinaryCents !== undefined) {
    return { priceCents: at.ordinaryCents, compareAtCents: null };
  }

  return set
    ? { priceCents: set.priceCents, compareAtCents: set.compareAtCents }
    : {
        priceCents: variant.priceCents,
        compareAtCents: variant.compareAtCents,
      };
}

/**
 * Takes stock for an order line, or refuses.
 *
 * A claim rather than a subtraction: the goods stay on the shelf until the
 * parcel is packed, and `allocate` is the thing that makes two people buying
 * the last one impossible to both win. Presales are counted rather than
 * allocated — there is nothing on a shelf to claim.
 */
export async function takeStock(
  orgId: string,
  orderLineId: string,
  variantId: string,
  quantity: number,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<boolean> {
  const [variant] = await on
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId))
    .limit(1);
  if (!variant) return false;

  /**
   * A presale takes a promise, not stock.
   *
   * The same conditional-update trick on a different column: the row must
   * still hold the count it was read with, so two people committing the last
   * of a three-hundred run cannot both win. A presale with no limit is a
   * promise the business has said it can keep any number of times, so it is
   * only counted.
   */
  if (
    onPreorder(
      variant,
      new Date(),
      dayIn(new Date(), await timezoneFor(variant.organizationId, on)),
    )
  ) {
    const sold = variant.preorderSold ?? 0;
    if (variant.preorderLimit !== null) {
      if (sold + quantity > variant.preorderLimit) return false;
      const taken = await on
        .update(shopVariants)
        .set({ preorderSold: sold + quantity })
        .where(
          and(
            eq(shopVariants.id, variantId),
            eq(shopVariants.preorderSold, sold),
          ),
        )
        .returning({ id: shopVariants.id });
      return taken.length > 0;
    }
    // Added in the statement, not from the figure read above: two sales at
    // once each wrote "read plus one", and the count lost one of them.
    await on
      .update(shopVariants)
      .set({ preorderSold: sql`${shopVariants.preorderSold} + ${quantity}` })
      .where(eq(shopVariants.id, variantId));
    return true;
  }

  /*
   * A made thing takes its parts, not itself.
   *
   * Before the `trackStock` check, and that order is the whole of it: a latte
   * has nothing on a shelf, so it is the variant least likely to be tracked —
   * and checking `trackStock` first would return true and take no milk. The
   * recipe is asked first and answers `null` when there is none, which is most
   * variants, and the ordinary path below carries on.
   *
   * A recipe that cannot be filled is a refusal, the same as an empty shelf.
   * `takeComponents` releases whatever it had already claimed before saying so,
   * because a latte short of milk must not leave the beans held by a sale that
   * never happened.
   */
  const made = await takeComponents(
    orgId,
    orderLineId,
    variantId,
    quantity,
    on,
  );
  if (made !== null) return made;

  // Not tracked at all, or on backorder because the business said it would
  // make more: both mean the order is accepted whatever the shelf says. The
  // claim is still recorded, so the count goes negative rather than the
  // commitment being invisible.
  if (!variant.trackStock) return true;
  if (variant.allowBackorder) {
    await allocate(
      orgId,
      orderLineId,
      variantId,
      quantity,
      { allowNegative: true },
      on,
    );
    return true;
  }

  return allocate(orgId, orderLineId, variantId, quantity, {}, on);
}

/** Puts back what an abandoned or failed checkout was holding. */
export async function returnStock(
  variantId: string,
  orderLineId: string,
  quantity: number,
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<void> {
  const [variant] = await on
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, variantId))
    .limit(1);
  if (!variant) return;

  // An abandoned presale releases the promise, the same way an abandoned
  // basket releases the stock it was holding.
  if (
    onPreorder(
      variant,
      new Date(),
      dayIn(new Date(), await timezoneFor(variant.organizationId, on)),
    )
  ) {
    await on
      .update(shopVariants)
      /*
       * Taken off in the statement, not from the figure read above. Written as
       * "read minus one", a release that read before a sale's guarded claim
       * and wrote after it erased that claim, and the run sold one past its
       * limit.
       */
      .set({
        preorderSold: sql`greatest(0, ${shopVariants.preorderSold} - ${quantity})`,
      })
      .where(eq(shopVariants.id, variantId));
    return;
  }

  /*
   * This puts a made thing's parts back too, and needs no help to.
   *
   * An allocation is keyed by the line *and* the stock row it came off, so a
   * latte's milk, beans and cup are three rows under one line id. Releasing the
   * line releases all three — which is why `takeComponents` claims them under
   * the line's own id rather than inventing keys of its own.
   */
  await release(orderLineId, on);
}

/**
 * The variant somebody means.
 *
 * Named explicitly, or the only one there is. A product with several and no
 * choice made is refused rather than guessed at: picking the first would sell
 * somebody a small when they wanted a large, and they would find out on
 * delivery.
 */
export async function buyableVariant(
  organizationId: string,
  productId: string,
  variantId: string | null,
): Promise<Variant | null> {
  const rows = await db
    .select()
    .from(shopVariants)
    .where(
      and(
        eq(shopVariants.organizationId, organizationId),
        eq(shopVariants.productId, productId),
        eq(shopVariants.active, true),
      ),
    )
    .orderBy(asc(shopVariants.position));

  if (variantId) return rows.find((v) => v.id === variantId) ?? null;
  return rows.length === 1 ? (rows[0] ?? null) : null;
}

/**
 * What a scanner just read, resolved to something sellable.
 *
 * Unique per business where it is set, so this answers one variant or none —
 * which is the whole requirement: a scan that resolved to two things would make
 * the till pick one and be wrong half the time, silently, at a counter.
 *
 * The product comes back with it because the till cannot ring a variant alone:
 * it needs the name to show, the price, and the product's own id. One query
 * each rather than a join, because the second only runs when the first found
 * something and a miss is the common case at a counter — somebody scans a
 * loyalty card, a delivery note, the back of their hand.
 *
 * Unpublished and inactive are refused here rather than filtered later. A shop
 * that took a product down has taken it down, and a till that still sold it
 * because the barcode was on the shelf is a till selling something with no
 * price anybody agreed to.
 */
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The product a variant of this business belongs to, or null for a variant
 * that is not this business's, or is nothing at all. The two are one answer,
 * so a caller cannot use it to learn what another business sells.
 */
export async function productOfVariant(
  organizationId: string,
  variantId: string,
): Promise<string | null> {
  if (!UUID_SHAPE.test(variantId)) return null;
  const [row] = await db
    .select({ productId: shopVariants.productId })
    .from(shopVariants)
    .where(
      and(
        eq(shopVariants.organizationId, organizationId),
        eq(shopVariants.id, variantId),
      ),
    )
    .limit(1);
  return row?.productId ?? null;
}

/** Whether a product id names one of this business's products. */
export async function ownsProduct(
  organizationId: string,
  productId: string,
): Promise<boolean> {
  if (!UUID_SHAPE.test(productId)) return false;
  const [row] = await db
    .select({ id: shopProducts.id })
    .from(shopProducts)
    .where(
      and(
        eq(shopProducts.organizationId, organizationId),
        eq(shopProducts.id, productId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function variantByBarcode(
  organizationId: string,
  code: string,
): Promise<{ product: Product; variant: Variant } | null> {
  const wanted = code.replace(/\s+/g, "");
  if (!wanted) return null;

  const [variant] = await db
    .select()
    .from(shopVariants)
    .where(
      and(
        eq(shopVariants.organizationId, organizationId),
        eq(shopVariants.barcode, wanted),
        eq(shopVariants.active, true),
      ),
    )
    .limit(1);
  if (!variant) return null;

  const [product] = await db
    .select()
    .from(shopProducts)
    .where(
      and(
        eq(shopProducts.organizationId, organizationId),
        eq(shopProducts.id, variant.productId),
        eq(shopProducts.status, "published"),
      ),
    )
    .limit(1);
  return product ? { product, variant } : null;
}

/** A url-safe slug from a name, and never empty. */
export function slugify(value: string, fallback = "item"): string {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      // Accents come off rather than becoming dashes: "Crème" is "creme", not
      // "cr-me", and a French shop's URLs should not look like a mistake.
      // NFKD splits a letter from its accent; this drops the accents.
      .replace(/\p{Diacritic}/gu, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || fallback
  );
}

/** The label a combination carries: "Medium / Blue". */
export function variantLabel(values: string[]): string | null {
  return values.length > 0 ? values.join(" / ") : null;
}
