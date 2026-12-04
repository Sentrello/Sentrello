import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  sql,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";
import { shop } from "./schema";

/**
 * The selling half: how things get to people, what they cost to send, what is
 * knocked off, what is in somebody's basket, and what was finally bought.
 */

/** A group of countries that share shipping rates. */
export const shopShippingZones = shop.table(
  "shipping_zones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    countries: jsonb("countries").$type<string[]>().notNull().default([]),
    /** Catches anywhere not named, so nobody reaches a checkout with no way to pay. */
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("shop_shipping_zones_org_idx").on(t.organizationId)],
);

/**
 * What a delivery costs.
 *
 * Four kinds, which between them cover what a small business actually offers:
 * a flat rate, a rate that depends on weight, one that depends on the order's
 * value, and collection in person. Free delivery over a threshold is a price
 * of zero with a minimum — not a fifth kind.
 */
export const shopShippingRates = shop.table(
  "shipping_rates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    zoneId: uuid("zone_id").notNull(),
    name: text("name").notNull(),
    /** flat | weight | price | pickup */
    kind: text("kind").notNull().default("flat"),
    priceCents: integer("price_cents").notNull().default(0),
    currency: text("currency"),
    taxClassId: uuid("tax_class_id"),
    /** Grams, for a weight rate. */
    minWeightGrams: integer("min_weight_grams"),
    maxWeightGrams: integer("max_weight_grams"),
    /** Cents, for a rate that depends on what the order is worth. */
    minOrderCents: integer("min_order_cents"),
    maxOrderCents: integer("max_order_cents"),
    minDeliveryDays: integer("min_delivery_days"),
    maxDeliveryDays: integer("max_delivery_days"),
    /** Where to collect from, for pickup. */
    pickupAddress: text("pickup_address"),
    active: boolean("active").notNull().default(true),
    position: integer("position").notNull().default(0),
  },
  (t) => [index("shop_shipping_rates_zone_idx").on(t.zoneId)],
);

/**
 * A code somebody types at the checkout.
 *
 * What a code is worth never changes after it is issued: a percentage edited
 * after it was advertised is a customer paying a different price from the one
 * they were promised. Stopping a code and issuing another is the honest way to
 * change your mind.
 */
export const shopDiscounts = shop.table(
  "discounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * The code a buyer types, or null for a sale that needs none.
     *
     * The two things a shop runs: "SPRING20", which somebody has to know, and
     * "20% off everything this weekend", which applies to whoever turns up.
     * One table because they are the same arithmetic and the same window —
     * only the way they are reached differs.
     */
    code: text("code"),
    /** percent | fixed | shipping */
    kind: text("kind").notNull().default("percent"),
    /** Basis points for a percentage, cents for a fixed amount. */
    value: integer("value").notNull(),
    minSubtotalCents: integer("min_subtotal_cents").notNull().default(0),
    /** Narrowed to one product or one collection, or neither. */
    productId: uuid("product_id"),
    collectionId: uuid("collection_id"),
    startsAt: timestamp("starts_at"),
    endsAt: timestamp("ends_at"),
    maxRedemptions: integer("max_redemptions"),
    /** Counted when money arrives, never when a checkout opens. */
    redemptions: integer("redemptions").notNull().default(0),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_discounts_org_idx").on(t.organizationId),
    // Upper-cased before it is stored, so two codes cannot differ by case
    // alone — to a buyer typing one off an email they are the same code.
    unique("shop_discounts_unique_code").on(t.organizationId, t.code),
  ],
);

/**
 * A basket, on the server.
 *
 * The reference is right about this and it is worth saying why: the browser holds a
 * token and nothing else. Every price, every tax line and every total is
 * computed here from rows here. A cart that lives in the browser is a cart
 * where the total is a suggestion from a stranger.
 */
export const shopCheckouts = shop.table(
  "checkouts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** What the storefront keeps. Long, random, and the only credential. */
    token: text("token").notNull(),
    email: text("email"),
    /**
     * Handed over at a counter rather than sent somewhere.
     *
     * A web basket needs an email: it is the only way to send a receipt and
     * the only way the buyer can find the order again. A person buying a
     * coffee has neither problem — they are standing there and they leave with
     * it — and asking a queue for an email address to sell them a coffee is
     * how a till becomes slower than a cash box.
     *
     * Set by the point-of-sale plugin. Nothing on the storefront sets it, and
     * a checkout that arrives from a website is what it always was.
     */
    inPerson: boolean("in_person").notNull().default(false),

    /**
     * How many people are eating, for a bill that might carry a service charge.
     *
     * Set by the till when somebody enters a party size. Null means nobody
     * counted — which is every counter sale, and is deliberately *not* treated
     * as a large party: an automatic gratuity disclosed for "parties of six or
     * more" must not land on a coffee.
     */
    guests: integer("guests"),

    /**
     * The mandatory charge on this bill, as the rate and the words that were
     * shown.
     *
     * Snapshotted from the business's settings when the charge is applied, not
     * read back from them at payment. An owner can change the percentage or the
     * wording on any Tuesday, and what this customer was charged — and what
     * they were told about it — has to stay what it was. The same reason the
     * choices on a line are copied beside it rather than looked up.
     *
     * The note is what the menu says. In at least one of our markets a required
     * charge is lawful only once it has been clearly disclosed in advance, so
     * the words are part of the record of the sale rather than a setting.
     */
    serviceChargeBp: integer("service_charge_bp"),
    serviceChargeNote: text("service_charge_note"),
    /**
     * A rehearsal, not a sale.
     *
     * Set when the basket is opened by a till in sandbox, so an owner can work
     * the whole thing — ring up, split, refund, cash up — with nothing reaching
     * the books. Carried onto the order rather than asked for again at payment:
     * by then the basket is gone from the screen, and a sale that was a
     * rehearsal when it was rung up cannot become real because somebody changed
     * a setting while the customer was deciding.
     *
     * **Not the same fact as `test_mode` on the order.** That one says the
     * payment went through a processor's test keys, which is what everybody
     * evaluating the product does and is a real sale in their own books. This
     * one says nobody was ever meant to be charged.
     */
    rehearsal: boolean("rehearsal").notNull().default(false),
    /** Snapshotted onto the order when it is placed. */
    shippingAddress: jsonb("shipping_address").$type<Address>(),
    /**
     * Where the customer is, for a basket with nothing to post.
     *
     * The rules name "the billing address of the customer" as the first item
     * of evidence for a digital supply, so that is the column it goes in
     * rather than a second one meaning the same thing. A download asks for a
     * country and nothing else — see `placeOfSupply`.
     */
    billingAddress: jsonb("billing_address").$type<Address>(),
    /**
     * What the proxy in front of us said about where the request came from.
     *
     * The second item of evidence, and free: a country the customer did not
     * type. Null on an instance with nothing in front of it, which is honest
     * — one item is all that shop can show, and the order records that too.
     */
    ipCountry: text("ip_country"),
    /**
     * Whether a customer has stood by a country that disagrees with their
     * connection.
     *
     * Two items that contradict each other establish nothing, and the rule is
     * to go back to the customer rather than to pick one. This is them having
     * answered. Cleared whenever the chosen country changes, so a confirmation
     * never carries over to a different answer.
     */
    placeConfirmed: boolean("place_confirmed").notNull().default(false),
    regionId: uuid("region_id"),
    currency: text("currency").notNull(),
    shippingRateId: uuid("shipping_rate_id"),
    discountId: uuid("discount_id"),
    discountCode: text("discount_code"),
    /** Which origin opened it, for spotting a storefront that stopped working. */
    origin: text("origin"),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    /** Abandoned baskets are swept, and stock they hold comes back. */
    completedAt: timestamp("completed_at"),
  },
  (t) => [
    index("shop_checkouts_org_idx").on(t.organizationId),
    unique("shop_checkouts_unique_token").on(t.token),
  ],
);

export const shopCheckoutLines = shop.table(
  "checkout_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /*
     * The basket owns the line. It carries no `organization_id`, so the sweep
     * that keyed every business table to `organizations` on 2026-09-27 went
     * past it, and deleting a business emptied the baskets and left what was
     * in them — rows nothing can reach and nothing sweeping by organization
     * can find. Keyed 2026-09-28.
     *
     * `variantId` stays unkeyed on purpose: the checkout routes already
     * re-read every line against the catalogue before anybody pays, so a
     * variant withdrawn mid-basket is reported to the shopper rather than
     * vanishing from under them.
     */
    checkoutId: uuid("checkout_id")
      .notNull()
      .references(() => shopCheckouts.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    /**
     * What makes this line different from another of the same thing.
     *
     * Empty for a website, where two of a mug are two of a mug. A till sells
     * the same flat white twice in a row with oat milk on one and not the
     * other, and those are not one line of two — they are made differently,
     * priced differently and handed to different people.
     *
     * Empty rather than null on purpose: Postgres counts nulls as distinct in
     * a unique index, so a nullable column would quietly let a storefront put
     * the same mug in the basket twice.
     */
    variationKey: text("variation_key").notNull().default(""),
    /**
     * What the choices add, per one of them.
     *
     * Kept beside the line rather than folded into the price, so a receipt can
     * still say 3.20 for the coffee and 0.50 for the oat milk — and so the
     * catalogue price stays the catalogue price.
     */
    surchargeCents: integer("surcharge_cents").notNull().default(0),
    /**
     * The price of one, where the caller set one instead of the catalogue.
     *
     * The till's price for a way of selling: a takeaway coffee at one figure
     * and the same coffee drunk in at another. Null is the catalogue's price,
     * which is every website line. It stands where the ordinary price stands,
     * so it is priced, taxed and discounted by exactly the same arithmetic.
     */
    basePriceCents: integer("base_price_cents"),
  },
  (t) => [
    index("shop_checkout_lines_checkout_idx").on(t.checkoutId),
    // One line per variant *as ordered*: adding the same thing the same way
    // twice is a bigger number, not a second row nobody can edit separately.
    unique("shop_checkout_lines_unique_variant").on(
      t.checkoutId,
      t.variantId,
      t.variationKey,
    ),
  ],
);

/** An address as somebody typed it, kept as written. */
export interface Address {
  name?: string;
  company?: string;
  line1?: string;
  line2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
}

/**
 * One thing that was relied on to say where the customer is.
 *
 * `kind` is the item as the rules name it, so the stored record reads the same
 * way the guidance does.
 */
export interface PlaceEvidence {
  kind: "billing-address" | "delivery-address" | "shop-location" | "ip-address";
  country: string;
  region?: string | null;
}

/**
 * What was bought.
 *
 * An order is a snapshot and not a set of pointers. The name, the price, the
 * tax rate and the address are copied onto it, because a product renamed next
 * month must not change what somebody's receipt says they bought.
 */
/**
 * Every payment event this shop has already acted on.
 *
 * The guard against acting twice used to be the order's own status: a paid
 * order refuses a second payment, a refunded one refuses a second refund. That
 * is exact while an order is refunded wholly and once, and it stops being a
 * guard the moment part of one can be handed back — a partly refunded order is
 * still `paid`, so a redelivered refund would be applied again and the customer
 * would be paid twice out of a business that is owed the difference.
 *
 * So the event is the thing that is claimed, once, by id. A processor retrying
 * a webhook sends the same id; the nightly sweep is deliberately keyed on the
 * order so it can run every night and settle a payment at most once; a till
 * draining its queue after an outage sends the id it minted when the sale was
 * rung. All three are the same event arriving again and all three are now
 * recognised as such rather than argued about from the order's state.
 *
 * Claimed on the way in, inside the order's own lock, so two deliveries landing
 * together cannot both pass the check before either writes.
 */
export const shopAppliedPaymentEvents = shop.table(
  "applied_payment_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * The order it was about. Kept for reading, never for deciding — the
     * uniqueness that matters is the event's, because an id arriving against
     * the wrong order is a bug rather than a second event.
     */
    orderId: uuid("order_id").notNull(),
    /** The processor's own id, or ours where we raised the event. */
    eventId: text("event_id").notNull(),
    /** What it said: paid, refunded, failed. For reading a history back. */
    status: text("status").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("shop_applied_events_order_idx").on(t.organizationId, t.orderId),
    unique("shop_applied_events_once").on(t.organizationId, t.eventId),
  ],
);

export const shopOrders = shop.table(
  "orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** What everybody calls it: S-1042. Unique per shop. */
    number: text("number").notNull(),
    /** The buyer's own link to it, with no account anywhere. */
    token: text("token").notNull(),
    /**
     * The basket this came from, so one basket cannot become two orders.
     *
     * Null on everything placed before the column existed, and on anything a
     * future path writes without a basket behind it.
     */
    checkoutId: uuid("checkout_id"),
    /** pending | paid | fulfilled | cancelled | refunded */
    status: text("status").notNull().default("pending"),
    /** unfulfilled | partial | fulfilled */
    fulfillmentStatus: text("fulfillment_status")
      .notNull()
      .default("unfulfilled"),
    email: text("email"),
    customerName: text("customer_name"),
    /** The CRM contact this buyer became, so a sale shows where the business looks. */
    contactId: uuid("contact_id"),
    shippingAddress: jsonb("shipping_address").$type<Address>(),
    billingAddress: jsonb("billing_address").$type<Address>(),
    /**
     * Where this sale was taxed, written down rather than re-derived.
     *
     * An order posted somewhere carries the address it went to, and the place
     * could always be read back off it. A download carries no address at all,
     * so before this column existed a sale to a German consumer left nothing
     * behind saying it was German — and a VAT return that cannot say which
     * member state a supply belongs to is a return that cannot be filed.
     * `taxBasis` says which rule placed it: counter, delivery or declared.
     */
    taxCountry: text("tax_country"),
    taxRegion: text("tax_region"),
    taxBasis: text("tax_basis"),
    /**
     * What the place was established from, kept for as long as the order is.
     *
     * Records behind a VAT return are asked about years later, and "we charged
     * 19%" is not an answer without "because these two things said Germany".
     */
    taxEvidence: jsonb("tax_evidence").$type<PlaceEvidence[]>(),
    currency: text("currency").notNull(),
    /**
     * What this sale was worth in the business's own money, fixed when it was
     * placed.
     *
     * A shop with a region priced in euros sells in euros while its books are
     * kept in its own currency, and the sale was posted straight: `totalCents`
     * went into the ledger as though euro cents were base cents. The dashboard
     * added six months of mixed currencies into one figure and rendered it in
     * one of them, and a customer's lifetime spend was labelled with whichever
     * currency their first order happened to be in.
     *
     * Fixed at the sale, the way an invoice carries the rate it was raised at,
     * so a rate recorded next March cannot restate what a month took. Null on
     * an order from before this column, and on a currency the business has
     * never priced — both count at par, which is what every figure did before,
     * and is exactly right for a shop selling in one currency.
     */
    rateMicro: integer("rate_micro"),
    subtotalCents: integer("subtotal_cents").notNull(),
    shippingCents: integer("shipping_cents").notNull().default(0),

    /**
     * The mandatory service charge on this sale, net of its own tax.
     *
     * Its own column rather than folded into the subtotal, because the ledger
     * credits it to a different account from the goods — it is the business's
     * revenue for service, not for food, and a business that has to report the
     * two separately cannot do it from one number. Carried onto the order so a
     * receipt reprinted next year says what this customer was charged, and the
     * wording they were shown with it.
     */
    serviceChargeCents: integer("service_charge_cents").notNull().default(0),
    serviceChargeNote: text("service_charge_note"),
    discountCents: integer("discount_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull(),
    /** What was actually taken, which is not always the total. */
    paidCents: integer("paid_cents").notNull().default(0),
    refundedCents: integer("refunded_cents").notNull().default(0),
    /**
     * What the processor kept, when it told us.
     *
     * Zero also means "never reported" — Stripe's fee is created
     * asynchronously and may not exist when the webhook arrives — and the two
     * are deliberately not distinguished, because both post the sale the same
     * way and neither is a number to show as fact.
     */
    feeCents: integer("fee_cents").notNull().default(0),
    discountCode: text("discount_code"),
    shippingName: text("shipping_name"),
    /** Which processor, and its own id for this payment. */
    provider: text("provider"),
    providerReference: text("provider_reference"),
    /** Whether this was taken in the processor's sandbox. */
    testMode: boolean("test_mode").notNull().default(false),
    /**
     * Rung up as practice, and posts nothing anywhere.
     *
     * Copied from the basket. A shop evaluating the product with a processor's
     * test keys is still keeping its own books and wants its figures — that is
     * `test_mode`. This is the till saying nobody was ever going to be charged,
     * which is the only thing that may silence the ledger.
     */
    rehearsal: boolean("rehearsal").notNull().default(false),
    note: text("note"),
    placedAt: timestamp("placed_at").defaultNow().notNull(),
    paidAt: timestamp("paid_at"),
    cancelledAt: timestamp("cancelled_at"),
    refundedAt: timestamp("refunded_at"),
  },
  (t) => [
    index("shop_orders_org_idx").on(t.organizationId, t.status),
    // A contact's orders, on their account page.
    index("shop_orders_contact_idx").on(t.organizationId, t.contactId),
    // One customer's orders, which are keyed by address.
    index("shop_orders_email_idx").on(t.organizationId, sql`lower(${t.email})`),
    unique("shop_orders_unique_number").on(t.organizationId, t.number),
    unique("shop_orders_unique_token").on(t.token),
  ],
);

export const shopOrderLines = shop.table(
  "order_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /*
     * The order owns the line, and only the order. Unkeyed until 2026-09-28,
     * which made this the worst of the set: `order_lines` has no
     * `organization_id`, so closing a business deleted every order and left
     * every line of every order behind — what was sold, at what price, taxed
     * at what rate, attached to nothing.
     */
    orderId: uuid("order_id")
      .notNull()
      .references(() => shopOrders.id, { onDelete: "cascade" }),
    /*
     * Kept for reporting; the line stands on its own if the product goes, so
     * neither of these is keyed. An order is a snapshot — the name, the price
     * and the tax rate are copied onto the line for exactly this reason — and
     * a cascade from `products` or `variants` would delete sales history
     * because somebody tidied last season's catalogue.
     */
    productId: uuid("product_id"),
    variantId: uuid("variant_id"),
    name: text("name").notNull(),
    sku: text("sku"),
    quantity: integer("quantity").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    /** @deprecated Basis points, read as `bp × 100`; `taxRatePpm` is exact. */
    taxRateBp: integer("tax_rate_bp").notNull().default(0),
    /** Millionths of the base — the exact rate this line was taxed at. */
    taxRatePpm: integer("tax_rate_ppm"),
    taxCents: integer("tax_cents").notNull().default(0),
    /** How many of this line have been sent. */
    fulfilledQty: integer("fulfilled_qty").notNull().default(0),
    /** What a digital line delivers, at the moment it was bought. */
    fileKey: text("file_key"),
  },
  (t) => [index("shop_order_lines_order_idx").on(t.orderId)],
);

/** A parcel, or a digital delivery. */
export const shopFulfillments = shop.table(
  "fulfillments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull(),
    /** Lines and quantities in this one, as {lineId, quantity}. */
    lines: jsonb("lines")
      .$type<{ lineId: string; quantity: number }[]>()
      .notNull()
      .default([]),
    carrier: text("carrier"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    notifiedAt: timestamp("notified_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("shop_fulfillments_order_idx").on(t.orderId)],
);

/**
 * What happened to an order, in order.
 *
 * A business ringing a customer about a delivery needs to know what was said
 * and when. Statuses answer "where is it"; this answers "what happened".
 */
export const shopOrderEvents = shop.table(
  "order_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull(),
    /** placed | paid | fulfilled | note | email | refunded | cancelled */
    type: text("type").notNull(),
    body: text("body"),
    /** Null when the shop itself did it — a webhook, a job. */
    userId: text("user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("shop_order_events_order_idx").on(t.orderId, t.createdAt)],
);

/** A time-limited link to what a digital purchase bought. */
export const shopDownloads = shop.table(
  "downloads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    downloadCount: integer("download_count").notNull().default(0),
    maxDownloads: integer("max_downloads"),
  },
  (t) => [
    index("shop_downloads_order_idx").on(t.orderId),
    // The download route finds a link by its token; without this it read
    // every link in every shop on each request. Found 10 October 2026.
    index("shop_downloads_token_idx").on(t.token),
  ],
);

/*
 * `shop.payment_accounts` was here.
 *
 * The Shop kept its own processor connection before Settings → Connections
 * existed. It has read from the shared table since 0.14.1 and copied anything
 * it still held across at boot; migration 0004 does that copy once and drops
 * the table, so there is nothing left to read and nothing left to define.
 */

/**
 * Who changed what in the shop.
 *
 * The catalogue's equivalent of an order's events: a price drop, a discount
 * created, a payment connection switched. Kept per organization and written by
 * middleware, so the one route somebody forgets to instrument does not exist.
 */
export const shopAuditLog = shop.table(
  "audit_log",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Null when a webhook or a job did it rather than a person. */
    userId: text("user_id"),
    userEmail: text("user_email"),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    /** The request, with anything credential-shaped redacted. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [index("shop_audit_log_org_idx").on(t.organizationId, t.at)],
);
