import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  sql,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema.
 *
 * Sentrello's own SubShop already owns `shop_products`, `shop_variants` and a
 * dozen more in the public schema, and both modules run on the same instance
 * here — ours sells Sentrello, this one sells whatever the customer sells. A
 * schema of its own means the two never argue about a noun, and it reads
 * better as well: `shop.products`, not `shop_products`.
 */
export const shop = pgSchema("shop");

/**
 * A shop a customer runs on their own instance.
 *
 * The shape is right about the things that hurt when they are wrong — a variant
 * is what is bought and priced, never a product; a checkout is a server-side
 * object so a price can never arrive from a browser; an order is a snapshot,
 * not a set of pointers to rows that will change.
 *
 * What is deliberately not here: channels, warehouses, gift cards and
 * translations. A channel is a price list for a sales surface, and a business
 * with under twenty staff has one; a warehouse is where stock is, and they
 * have one of those too. Regions carry the part of channels that matters to
 * them — a currency and the countries it applies to. If a business ever needs
 * a second warehouse it needs the Inventory module, not a copy of it in here.
 */

/** How the shop behaves, one row per organization. */
export const shopSettings = shop.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** The name above the storefront. Falls back to the business's own. */
  name: text("name"),
  /** What the shop prices in when no region says otherwise. */
  currency: text("currency").notNull().default("USD"),
  /**
   * Whether that currency is somebody's answer, or only where the row began.
   *
   * The row is made the first time anything asks, and a new instance asks
   * before the business has said what it trades in — so the shop was created
   * in dollars, the business then chose Canadian ones, and the till went on
   * pricing in "US$". Until this is true the shop follows the business; a
   * currency chosen on the shop's own screen, or one the shop has already
   * sold in, is kept. See `settingsFor`.
   */
  currencyChosen: boolean("currency_chosen").notNull().default(false),
  /**
   * Whether the prices somebody types already include tax.
   *
   * The UK and the EU quote gross to consumers; the US quotes net and adds
   * tax at the till. Getting this wrong does not change a total by a rounding
   * error — it changes it by the tax rate.
   */
  pricesIncludeTax: boolean("prices_include_tax").notNull().default(false),
  /**
   * Where a storefront may live.
   *
   * The shop is headless: the admin runs on the instance, and the storefront
   * can be any site the business owns. Nothing else may call the public API,
   * because a shop that answers everybody is a shop anybody can scrape and
   * embed.
   */
  allowedOrigins: jsonb("allowed_origins")
    .$type<string[]>()
    .notNull()
    .default([]),
  /** Whether the instance also serves its own storefront pages. */
  hostedStorefront: boolean("hosted_storefront").notNull().default(true),
  /** Prefix for order numbers, so invoices and orders are told apart. */
  orderPrefix: text("order_prefix").notNull().default("S"),
  /** Where order notifications go. Null means the business's own address. */
  notifyEmail: text("notify_email"),
  /** Whether paid orders post to the ledger. On unless somebody says not. */
  postToLedger: boolean("post_to_ledger").notNull().default(true),
  /**
   * How stock is valued when it is sold: "fifo" or "average".
   *
   * FIFO by default. Both are permitted everywhere Sentrello sells — the US
   * under GAAP, and the UK, the EU and Canada under IAS 2 — which is why there
   * are two and not three: LIFO is permitted in the US and prohibited under
   * IAS 2, so a business that chose it and later sold into Canada or the EU
   * would have books it could not use.
   */
  costBasis: text("cost_basis").notNull().default("fifo"),
  /**
   * The shop's own logo, when it should not wear the business's.
   *
   * A file name under the shop's image directory, written by the upload route
   * and never by a caller. Null means the storefront shows the logo on the
   * business's default invoice template, which is the one its customers
   * already know from their bills.
   */
  logoPath: text("logo_path"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

/**
 * Categories and collections in one table.
 *
 * Shops often keep them apart, and the distinction is real: a category is where
 * a product *belongs* and there is one of them; a collection is a set somebody
 * curated — "Summer", "On sale" — and a product can be in several. One table
 * with a kind keeps that difference without two of everything around it.
 */
export const shopCategories = shop.table(
  "categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** category | collection */
    kind: text("kind").notNull().default("category"),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    /** Categories nest; collections do not, and leave this null. */
    parentId: uuid("parent_id"),
    /**
     * A picture for the category, which nothing sets and nothing draws.
     *
     * The storefront lists categories as names. A tile with a photograph on
     * it is a real shop feature and this is where it would go, but nothing is
     * claimed about it anywhere — not on the page, not in the documentation —
     * so it is scaffolding rather than a gap. Noted so the next sweep for
     * columns that decide nothing stops here rather than working it out
     * again.
     */
    imagePath: text("image_path"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_categories_org_idx").on(t.organizationId, t.kind),
    // The slug is in the storefront's URLs, so it has to be unique per shop.
    unique("shop_categories_unique_slug").on(t.organizationId, t.slug),
  ],
);

/**
 * What tax applies to a thing, and where.
 *
 * A tax class is "this is food" or "this is a book"; the rates say what that
 * means in each country. Split because a business selling into three countries
 * should say *what* something is once, and the rates change without touching a
 * single product.
 */
export const shopTaxClasses = shop.table(
  "tax_classes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The one applied to anything that names no other. */
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_tax_classes_org_idx").on(t.organizationId),
    unique("shop_tax_classes_unique_name").on(t.organizationId, t.name),
  ],
);

export const shopTaxRates = shop.table(
  "tax_rates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taxClassId: uuid("tax_class_id").notNull(),
    /** ISO 3166-1 alpha-2. */
    country: text("country").notNull(),
    /**
     * A subdivision, where a country taxes below national level.
     *
     * The US does — a state, and often a city on top of it — and Canada does
     * with PST and Quebec's QST beside GST/HST. Null means the whole country.
     */
    region: text("region"),
    /** @deprecated Basis points, read as `bp × 100`; `ratePpm` is exact. */
    rateBp: integer("rate_bp").notNull(),
    /**
     * Millionths of the base. 99,750 is Quebec's QST, 9.975%, exactly — the
     * rate basis points cannot say, which is why this column exists. Null
     * means the row predates the finer unit and reads as `rateBp × 100`.
     */
    ratePpm: integer("rate_ppm"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_tax_rates_org_idx").on(t.organizationId, t.country),
    unique("shop_tax_rates_unique_place").on(
      t.organizationId,
      t.taxClassId,
      t.country,
      t.region,
    ),
  ],
);

/**
 * Where the shop sells, in what currency.
 *
 * Elsewhere this is a channel and there can be many; here it is the country
 * list and the currency, which is the part a small business actually uses. The
 * default region catches everybody from a country nobody listed.
 */
export const shopRegions = shop.table(
  "regions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    currency: text("currency").notNull(),
    countries: jsonb("countries").$type<string[]>().notNull().default([]),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("shop_regions_org_idx").on(t.organizationId)],
);

/**
 * What kind of thing this is, and therefore what is known about it.
 *
 * A product type earns its place the moment a business sells more than one kind
 * of thing: a shirt has a colour and a size, a book has an author and an ISBN,
 * and neither wants the other's fields. The type carries the list of
 * attributes, so adding "Material" to shirts adds it to every shirt rather than
 * to one.
 *
 * `hasVariants` says which of those a type is — a t-shirt or a paperback — and
 * it is a label rather than a rule. What actually decides is each attribute's
 * own `scope`: a `variant` attribute is what variants are built from, three
 * colours and four sizes being twelve things to sell, and a `product` one is
 * description. The builder appears when the type has a variant-scoped attribute
 * and not otherwise.
 *
 * This said the column was the difference, which it has never been: nothing on
 * the server or in the variant builder reads it, so a type marked "one of a
 * kind" with a variant attribute still builds variants. The scope is the finer
 * statement and the right one to obey; the comment was describing an
 * arrangement that was never built.
 */
export const shopProductTypes = shop.table(
  "product_types",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /** physical | digital | service — what a product of this type is. */
    kind: text("kind").notNull().default("physical"),
    hasVariants: boolean("has_variants").notNull().default(false),
    taxClassId: uuid("tax_class_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_product_types_org_idx").on(t.organizationId),
    unique("shop_product_types_unique_slug").on(t.organizationId, t.slug),
  ],
);

/**
 * A thing that can be known about a product: Colour, Size, Material, Author.
 *
 * Defined once for the business rather than per product, which is the whole
 * point — "Colour" means the same thing on a shirt and on a mug, so a
 * storefront can filter on it and a report can group by it.
 */
export const shopAttributes = shop.table(
  "attributes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /**
     * dropdown | multiselect | swatch | text | numeric | boolean | date
     *
     * The first three choose from a list this attribute owns; the rest are
     * typed straight onto the product. Only list attributes can build
     * variants — "3 of Material: cotton" is not a thing to sell.
     */
    inputType: text("input_type").notNull().default("dropdown"),
    /** "cm", "kg" — shown after a numeric value, never parsed from it. */
    unit: text("unit"),
    /** Whether the storefront may filter on it. */
    filterable: boolean("filterable").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_attributes_org_idx").on(t.organizationId),
    unique("shop_attributes_unique_slug").on(t.organizationId, t.slug),
  ],
);

/**
 * One of the choices a list attribute offers.
 *
 * Keyed to its attribute since 2026-09-28. It carries no `organization_id` of
 * its own — it belongs to the attribute, which belongs to the business — so
 * the sweep that keyed every business table to `organizations` on the 27th
 * passed it over, and deleting a business took the attributes and left the
 * choices: rows no query reaches and no sweep by organization can see.
 */
export const shopAttributeValues = shop.table(
  "attribute_values",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    attributeId: uuid("attribute_id")
      .notNull()
      .references(() => shopAttributes.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /** A colour or a small image, for a swatch attribute. */
    swatch: text("swatch"),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    index("shop_attribute_values_attribute_idx").on(t.attributeId, t.position),
    unique("shop_attribute_values_unique_slug").on(t.attributeId, t.slug),
  ],
);

/**
 * Which attributes a type carries, and which of them make the variants.
 *
 * `scope` is the split between product attributes and variant attributes, and
 * it is a real distinction: an author is a fact about the book, a size is a
 * different thing on the shelf.
 */
export const shopProductTypeAttributes = shop.table(
  "product_type_attributes",
  {
    productTypeId: uuid("product_type_id")
      .notNull()
      .references(() => shopProductTypes.id, { onDelete: "cascade" }),
    // Two keys, because both halves make the row: "this type carries this
    // attribute" means nothing once either end is gone. Until 2026-09-28 it
    // had neither, and the routes tidied by hand on both delete paths — which
    // covers a press on a screen and not a cascade from above it.
    attributeId: uuid("attribute_id")
      .notNull()
      .references(() => shopAttributes.id, { onDelete: "cascade" }),
    /** product | variant */
    scope: text("scope").notNull().default("product"),
    required: boolean("required").notNull().default(false),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    unique("shop_product_type_attributes_unique").on(
      t.productTypeId,
      t.attributeId,
      t.scope,
    ),
    index("shop_product_type_attributes_type_idx").on(t.productTypeId),
  ],
);

/**
 * What one product says for one attribute.
 *
 * Variants are not here on purpose. A variant is defined by the product's
 * options, which is what the storefront, the basket and every order line
 * already read; a variant-scoped attribute is what those options are built
 * *from* when a product is given a type. Two tables claiming to say what a
 * variant is would be two answers to "what did they buy".
 *
 * A list attribute stores a value id; a typed one stores the text, because a
 * number and a date are not worth a row in a values table nobody will reuse.
 */
export const shopProductAttributeValues = shop.table(
  "product_attribute_values",
  {
    productId: uuid("product_id")
      .notNull()
      .references(() => shopProducts.id, { onDelete: "cascade" }),
    /*
     * `attributeId` and `valueId` are deliberately unkeyed. Deleting an
     * attribute is already refused with a 409 while any product still says
     * something for it, so there is no cascade to define here — and defining
     * one would turn that refusal into a silent erasure of the catalogue's
     * own descriptions. The product is the owner; the attribute is a
     * reference the route guards.
     */
    attributeId: uuid("attribute_id").notNull(),
    valueId: uuid("value_id"),
    plainValue: text("plain_value"),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    index("shop_product_attribute_values_product_idx").on(t.productId),
    index("shop_product_attribute_values_attribute_idx").on(t.attributeId),
  ],
);

export const shopProducts = shop.table(
  "products",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    /** physical | digital | service */
    kind: text("kind").notNull().default("physical"),
    /** draft | published. Draft is invisible to the storefront entirely. */
    status: text("status").notNull().default("draft"),
    categoryId: uuid("category_id"),
    /** What kind of thing it is, and so what is known about it. */
    productTypeId: uuid("product_type_id"),
    taxClassId: uuid("tax_class_id"),
    /** Grams. Weight-based shipping needs it; a service has none. */
    weightGrams: integer("weight_grams"),
    /**
     * Somewhere else takes the money.
     *
     * A distributor, a marketplace, or a booking system the business already
     * runs: the product belongs in the catalogue so the shop reads as the
     * whole range, and somebody else takes the money.
     *
     * Set on a product, https only, and the basket refuses it — a thing that
     * is bought elsewhere must not also be buyable here.
     */
    externalCheckoutUrl: text("external_checkout_url"),
    /** What a search engine and a shared link show. */
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_products_org_idx").on(t.organizationId, t.status),
    unique("shop_products_unique_slug").on(t.organizationId, t.slug),
  ],
);

/** Which collections a product is in. A category is a column; these are a set. */
export const shopProductCollections = shop.table(
  "product_collections",
  {
    // Both halves own it, as in any pure join table: a membership outlives
    // neither the product nor the collection. Unkeyed until 2026-09-28.
    productId: uuid("product_id")
      .notNull()
      .references(() => shopProducts.id, { onDelete: "cascade" }),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => shopCategories.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("shop_product_collections_unique").on(t.productId, t.collectionId),
    index("shop_product_collections_collection_idx").on(t.collectionId),
  ],
);

/** Photographs. Stored as WebP the platform produced, never as uploaded. */
export const shopMedia = shop.table(
  "media",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => shopProducts.id, { onDelete: "cascade" }),
    /** File name under the shop's own images directory. */
    path: text("path").notNull(),
    alt: text("alt"),
    width: integer("width"),
    height: integer("height"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("shop_media_product_idx").on(t.productId, t.position)],
);

/** A way a product varies — Size, Colour — with the values it can take. */
export const shopOptions = shop.table(
  "options",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    productId: uuid("product_id")
      .notNull()
      .references(() => shopProducts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [index("shop_options_product_idx").on(t.productId)],
);

export const shopOptionValues = shop.table(
  "option_values",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => shopOptions.id, { onDelete: "cascade" }),
    value: text("value").notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [index("shop_option_values_option_idx").on(t.optionId)],
);

/**
 * What is actually bought.
 *
 * A price, a stock level and an SKU belong to the variant and never to the
 * product — a medium costs what a medium costs. A product with no options
 * still has exactly one variant, created with it, so nothing downstream ever
 * has to cope with something that cannot be bought.
 */
export const shopVariants = shop.table(
  "variants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /*
     * Keyed since 2026-09-28. It was a bare column, and the delete route's
     * hand-written cascade was the only thing that removed a variant with
     * its product — which held for as long as everybody went through the
     * route, and not one moment longer. The same was true of the pictures.
     */
    productId: uuid("product_id")
      .notNull()
      .references(() => shopProducts.id, { onDelete: "cascade" }),
    /** "Medium / Blue", or null for the only one. */
    name: text("name"),
    sku: text("sku"),
    /**
     * What a scanner reads off the packet. EAN-13, UPC-A, or whatever is on it.
     *
     * **Not the SKU, and conflating the two is the mistake to avoid.** A SKU is
     * the shop's own name for a thing — "BLU-M", chosen by whoever set the
     * catalogue up, and meaningful only inside this business. A barcode is the
     * manufacturer's, printed on the packet, and the same tin of beans carries
     * the same one in every shop in the country. A product routinely has both
     * and they are rarely equal; a shop that keyed one off the other finds out
     * the first time somebody scans something.
     *
     * Free text rather than a checked format. There are at least five symbologies
     * a counter meets — EAN-13, EAN-8, UPC-A, UPC-E, Code 128 — plus the ones a
     * shop prints itself for loose goods, and a column that refused anything it
     * did not recognise would refuse a shop its own labels.
     */
    barcode: text("barcode"),
    /** In the shop's default currency. Other currencies are priced below. */
    priceCents: integer("price_cents").notNull(),
    /** What it cost the business. Margin, and nothing a customer sees. */
    costCents: integer("cost_cents"),
    /** Was-price, for showing a reduction honestly. */
    compareAtCents: integer("compare_at_cents"),
    /** Null means limitless, which is what a digital product has. */
    /**
     * Unread since stock moved into rows per location, 2026-09-05.
     *
     * Migration 0006 copied every count into a warehouse and nothing reads
     * this column now. It said here that it would be dropped in the release
     * after, and it was not — a month and several releases later, which is how
     * a note stops describing the product.
     *
     * It is staying, and this says why rather than promising again. Dropping a
     * column from a shipped schema is the one kind of migration this project
     * does not write: it is not backward-compatible, so an instance rolled back
     * one release meets a table it cannot read. The cost of keeping it is one
     * nullable integer per variant that nothing selects.
     */
    stockQty: integer("stock_qty"),
    /** Whether to keep count at all. */
    trackStock: boolean("track_stock").notNull().default(true),
    /** Selling past zero, for a business that makes to order. */
    allowBackorder: boolean("allow_backorder").notNull().default(false),
    /** Tell somebody before it runs out rather than after. */
    lowStockThreshold: integer("low_stock_threshold"),
    weightGrams: integer("weight_grams"),
    /** What a digital purchase delivers, under the instance's files directory. */
    fileKey: text("file_key"),
    /**
     * Selling it before it exists.
     *
     * A presale is not a backorder: the buyer is told what they are buying and
     * when it ships, the shop counts how many it has promised, and it stops at
     * the number the business can actually make. `preorderEndsAt` is when it
     * stops being a presale — after that it is an ordinary line with ordinary
     * stock, and nothing has to be edited on the day.
     */
    preorder: boolean("preorder").notNull().default(false),
    preorderEndsAt: timestamp("preorder_ends_at"),
    /** How many may be promised in total. Null is as many as are asked for. */
    preorderLimit: integer("preorder_limit"),
    /** How many have been. Counted here so a promise cannot be double-sold. */
    preorderSold: integer("preorder_sold").notNull().default(0),
    /** What the buyer is told: "ships from 14 March". */
    preorderNote: text("preorder_note"),
    active: boolean("active").notNull().default(true),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_variants_product_idx").on(t.productId),
    index("shop_variants_org_idx").on(t.organizationId),
    /*
     * One barcode, one variant, per business.
     *
     * A scan has to resolve to exactly one thing or it is not a scan — two
     * variants sharing a code means the till picks one and is wrong half the
     * time, silently, at a counter. Partial, because most variants have no
     * barcode at all and a plain unique index would then allow exactly one of
     * them.
     */
    uniqueIndex("shop_variants_barcode_once")
      .on(t.organizationId, t.barcode)
      .where(sql`barcode IS NOT NULL`),
  ],
);

export const shopVariantValues = shop.table(
  "variant_values",
  {
    // A join table again, and again both ends own it: "this variant is the
    // large one" is not a fact that survives either the variant or the value.
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    optionValueId: uuid("option_value_id")
      .notNull()
      .references(() => shopOptionValues.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("shop_variant_values_unique").on(t.variantId, t.optionValueId),
    index("shop_variant_values_variant_idx").on(t.variantId),
  ],
);

/** A price in another currency, set rather than converted. */
export const shopVariantPrices = shop.table(
  "variant_prices",
  {
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    currency: text("currency").notNull(),
    priceCents: integer("price_cents").notNull(),
    compareAtCents: integer("compare_at_cents"),
  },
  (t) => [unique("shop_variant_prices_unique").on(t.variantId, t.currency)],
);

/**
 * A happy hour, and anything else priced by the clock.
 *
 * **A window, not a flag on a product.** The bar down the road runs Monday to
 * Friday, noon until four, on a few drinks and a few plates — not on the whole
 * menu and not on a single day. So a window carries the schedule and the items
 * carry the prices, which is how every restaurant till worth copying does it:
 * a second short menu that switches itself on, rather than a discount somebody
 * has to remember to press.
 *
 * **Minutes from local midnight, not a time or a timestamp.** A schedule is
 * "noon to four" in the business's own day, which is not a moment and has no
 * zone of its own — the zone comes from the organization when the question is
 * asked. Storing a `time` would invite somebody to compare it with `now()` on a
 * server in another country, which is the mistake the dates rule exists for.
 *
 * `endMinute` may be *smaller* than `startMinute`, and that is a window that
 * crosses midnight — nine at night until two in the morning is a real
 * late-licence offer. The day it belongs to is the day it starts.
 */
export const shopPriceWindows = shop.table(
  "price_windows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),

    /** What staff call it. Printed on the receipt beside the line. */
    name: text("name").notNull(),

    /**
     * Which days, as ISO weekday numbers: 1 is Monday, 7 is Sunday.
     *
     * ISO rather than JavaScript's 0-is-Sunday, because the screen says
     * "Monday to Friday" and `[1,2,3,4,5]` reads as that. The conversion from
     * whatever the clock gives us happens once, where the question is asked.
     */
    weekdays: integer("weekdays").array().notNull().default([]),

    startMinute: integer("start_minute").notNull(),
    endMinute: integer("end_minute").notNull(),

    /**
     * Where it applies, and both default to the counter.
     *
     * A noon-to-four offer is usually a premises offer: somebody at the bar
     * gets it and somebody ordering a delivery at half past two does not. That
     * is the common case rather than the only one, so it is two switches and
     * the till is the one that starts on.
     */
    atTill: boolean("at_till").notNull().default(true),
    online: boolean("online").notNull().default(false),

    /** Off without being deleted, so last summer's offer can come back. */
    active: boolean("active").notNull().default(true),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("shop_price_windows_org_idx").on(t.organizationId, t.active)],
);

/**
 * What a window actually changes, one variant at a time.
 *
 * A price rather than a percentage. "Two pounds off" and "half price" are both
 * ways of arriving at a number, and the number is what a customer is charged,
 * what the ledger posts and what the receipt has to say. Storing the
 * instruction instead means recomputing it every time anybody asks what
 * something cost, and disagreeing with the receipt the day a base price moves.
 *
 * Per currency, the same way the ordinary override is, so a window on a shop
 * that sells in two currencies does not quietly price one of them at the
 * other's number. See [`shopVariantPrices`] above, whose shape this copies on
 * purpose.
 */
export const shopPriceWindowItems = shop.table(
  "price_window_items",
  {
    windowId: uuid("window_id")
      .notNull()
      .references(() => shopPriceWindows.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    currency: text("currency").notNull(),
    priceCents: integer("price_cents").notNull(),
  },
  (t) => [
    unique("shop_price_window_items_unique").on(
      t.windowId,
      t.variantId,
      t.currency,
    ),
    index("shop_price_window_items_variant_idx").on(t.variantId),
  ],
);

/**
 * A customer's own account, which is not a user of this software.
 *
 * Kept here, deliberately apart from the platform's users, for three reasons
 * and the third is the decisive one.
 *
 * A customer must never be able to do anything a member of staff can. Sharing
 * the staff session would make that a rule somebody has to keep enforcing on
 * every route ever written; a separate session makes it structural, because a
 * customer's cookie is not a staff session and no staff route has ever heard
 * of it.
 *
 * The blast radius of a mistake is then one customer's own orders rather than
 * a business's books.
 *
 * And a shop with five thousand customers has five thousand people who sign
 * in and nought extra members of staff. They are not users. They are people
 * who bought something.
 */
export const shopCustomers = shop.table(
  "customers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * The CRM contact this is. Every module ties into the platform's own
     * people rather than keeping a second list, so a customer who asks to be
     * forgotten is forgotten once.
     */
    contactId: uuid("contact_id"),
    email: text("email").notNull(),
    /** Argon2id, from Bun's own hashing. Never the password. */
    passwordHash: text("password_hash").notNull(),
    name: text("name"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastSignInAt: timestamp("last_sign_in_at"),
    /**
     * When the inbox answered. Until then the account is a password and an
     * address somebody typed, and it is tied to nothing — no CRM contact, no
     * orders matched by email, no subscriptions, no account page.
     *
     * Before 10 October 2026 a sign-up was trusted on sight: anybody could make
     * an account with a customer's address and read that customer's orders,
     * cancel their subscriptions and open their `/account/` page.
     */
    emailConfirmedAt: timestamp("email_confirmed_at"),
    /** A hash of the link in the confirmation email. Never the link. */
    confirmTokenHash: text("confirm_token_hash"),
    confirmExpiresAt: timestamp("confirm_expires_at"),
  },
  (t) => [
    // One account per address per shop. Two would be two people as far as
    // every screen is concerned, and one of them would never receive anything.
    unique("shop_customers_unique").on(t.organizationId, t.email),
  ],
);

/**
 * A signed-in customer, as a row rather than a claim in a token.
 *
 * A row can be deleted, which is what signing out has to mean — and what
 * "sign me out everywhere" has to mean after somebody's password is changed.
 * A self-describing token cannot be withdrawn before it expires.
 *
 * The token itself is never stored. What is kept is a hash of it, so a copy of
 * this table is not a set of working sessions.
 */
export const shopCustomerSessions = shop.table(
  "customer_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // A session whose customer is gone is a token that still hashes to a row.
    // Signing out and changing a password both delete by hand; deleting the
    // account, or the business, did neither until 2026-09-28.
    customerId: uuid("customer_id")
      .notNull()
      .references(() => shopCustomers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [
    unique("shop_customer_sessions_token").on(t.tokenHash),
    index("shop_customer_sessions_customer_idx").on(t.customerId),
  ],
);
