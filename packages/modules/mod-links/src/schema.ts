import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema.
 *
 * `links.links` reads better than `link_links`, and a schema of its own means
 * this module can never argue with another about a noun as ordinary as "tags"
 * or "events" — both of which already exist elsewhere in the product meaning
 * something entirely different.
 */
export const links = pgSchema("links");

/**
 * A domain the business points at this instance.
 *
 * Short links are worth having because they are short and because they carry
 * the business's own name. `pay.acme.com/spring` is a link somebody trusts;
 * a link on our domain is an advert for us, which is not what they bought.
 *
 * Verification is by DNS: the business adds a TXT record with a token from
 * here, and the instance checks it. Without that step, anybody could claim a
 * domain they do not own and have this instance serve redirects under it.
 */
export const domains = links.table(
  "domains",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Lowercase, no scheme, no trailing dot. */
    host: text("host").notNull(),
    /** What the business is asked to put in DNS. */
    verifyToken: text("verify_token").notNull(),
    verifiedAt: timestamp("verified_at"),
    /** Where `/` goes on this domain, since a bare host has to answer. */
    rootUrl: text("root_url"),
    /** Where an unknown key goes, rather than a bare 404. */
    notFoundUrl: text("not_found_url"),
    /*
     * `is_default` stood here from the first migration until 2026-09-28.
     *
     * It was meant to be the host a new link takes when nobody picks one, and
     * nothing ever wrote it: no route set it, no form offered it, and every
     * read of a domain ignored it. False on every row of every instance is
     * not a half-finished feature, it is a question the link form already
     * asks out loud in a select — so the column went rather than growing a
     * screen to argue with the one already there.
     */
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("domains_org_idx").on(t.organizationId),
    // One instance serves one business per host, or a redirect is ambiguous.
    unique("domains_host").on(t.host),
  ],
);

/** Somewhere to put links, because a business with two hundred needs one. */
export const folders = links.table(
  "folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("folders_org_idx").on(t.organizationId)],
);

/** A label across folders — a campaign runs in several of them. */
export const tags = links.table(
  "tags",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").notNull().default("#94a3b8"),
  },
  (t) => [
    index("tags_org_idx").on(t.organizationId),
    unique("tags_org_name").on(t.organizationId, t.name),
  ],
);

/**
 * The link itself.
 *
 * Everything a business can decide about where somebody lands, in one row:
 * where it goes, who it goes somewhere else for, when it stops working, and
 * what it says about itself when it is pasted into a chat window.
 */
export const link = links.table(
  "links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Null means this instance's own host, under its links prefix. */
    domainId: uuid("domain_id"),
    /** The bit after the slash. Case-sensitive, as every shortener's is. */
    key: text("key").notNull(),
    url: text("url").notNull(),

    /** Organisation, for the person who has two hundred of these. */
    folderId: uuid("folder_id"),
    comment: text("comment"),
    archivedAt: timestamp("archived_at"),
    /**
     * The business's own id for it.
     *
     * What makes this usable from another system: a shop creates a link per
     * product and needs to find it again by product id, not by remembering a
     * uuid we made up.
     */
    externalId: text("external_id"),

    /** When it stops working, and where it sends people afterwards. */
    expiresAt: timestamp("expires_at"),
    expiredUrl: text("expired_url"),

    /**
     * Sealed, never returned, and compared in constant time.
     *
     * A link password is not an account: it is one shared word protecting one
     * destination, and it is stored the way every other secret in the product
     * is because businesses reuse words.
     */
    password: text("password"),

    /** Show the destination inside a frame rather than navigating to it. */
    cloak: boolean("cloak").notNull().default(false),
    /** Whether search engines may index the short link itself. */
    indexable: boolean("indexable").notNull().default(false),

    /** Somewhere else for phones, because an app link is not a web page. */
    iosUrl: text("ios_url"),
    androidUrl: text("android_url"),
    /** `{ "GB": "https://…" }` — a country code to a destination. */
    geo: jsonb("geo").$type<Record<string, string>>(),

    /** Added to the destination so the business's own analytics agree. */
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    utmTerm: text("utm_term"),
    utmContent: text("utm_content"),

    /** What it looks like when somebody pastes it somewhere. */
    previewTitle: text("preview_title"),
    previewDescription: text("preview_description"),
    previewImageUrl: text("preview_image_url"),

    /**
     * Two to four destinations and the share of traffic each gets.
     *
     * `[{ url, percent }]`. A visitor is assigned deterministically from their
     * own hash, so somebody who clicks twice sees the same page twice — a test
     * that reshuffles on every click measures nothing.
     */
    testVariants:
      jsonb("test_variants").$type<{ url: string; percent: number }[]>(),
    testStartedAt: timestamp("test_started_at"),
    testEndsAt: timestamp("test_ends_at"),

    /** Whether this link follows people past the click into leads and sales. */
    trackConversion: boolean("track_conversion").notNull().default(false),

    createdBy: text("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("links_org_idx").on(t.organizationId),
    /**
     * One key per domain, and the null domain is this instance's own.
     *
     * Postgres treats nulls as distinct in a unique index, so the instance's
     * own host would accept the same key twice. The constraint below is on a
     * generated coalesce instead — see the migration.
     */
    unique("links_domain_key").on(t.domainId, t.key),
    index("links_external_idx").on(t.organizationId, t.externalId),
  ],
);

/**
 * Which tags are on which link.
 *
 * The one table here with no `organizationId`, because it has no meaning
 * apart from the two rows it joins — and for the same reason the only one
 * that a deleted organization used to leave behind. Every business table got
 * a key to `organizations` on 2026-09-27; this one was passed over, so
 * dropping a business cascaded its links and its tags away and left the pairs
 * between them, pointing at nothing and reachable by nothing. Two keys of its
 * own, added 2026-09-28, which is the only shape that can be right here: the
 * pair goes when either half of it does.
 */
export const linkTags = links.table(
  "link_tags",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => link.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("link_tags_link_idx").on(t.linkId),
    unique("link_tags_pair").on(t.linkId, t.tagId),
  ],
);

/**
 * One click.
 *
 * **No address is kept unless the business asks for one**, and this comment
 * said "no IP address is stored, ever" directly above the column that stores
 * one until 2026-09-27. The behaviour was right and the sentence was wrong,
 * which is the worse way round: it is the sort of line somebody lifts into
 * their own privacy notice.
 *
 * What is always kept is `visitorHash`: the day's HMAC of the address and
 * the browser string, with a salt that rotates daily — enough to count the
 * same visitor twice in an afternoon, and useless for following them into
 * next week or turning back into an address.
 *
 * What is kept only on request is `visitorIp`, below: off by default, on
 * only when a business sets `storeAddresses`, and cleared by a nightly job
 * once it is past the retention window.
 *
 * The country comes from a header a reverse proxy set, or it is unknown. This
 * product's argument is that a business's data stays on its own machine, and
 * asking a geolocation service where a visitor lives would send every visitor's
 * address to a third party on every click.
 */
export const clicks = links.table(
  "clicks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    linkId: uuid("link_id").notNull(),
    at: timestamp("at").notNull().defaultNow(),

    /**
     * What a conversion is later matched against.
     *
     * Handed to the destination as a query parameter and kept by the
     * business's own site in a first-party cookie. It is the whole of the
     * attribution chain, so it is random and long enough not to be guessed.
     */
    clickId: text("click_id").notNull(),
    visitorHash: text("visitor_hash"),
    /**
     * The address, when the business has chosen to keep it.
     *
     * Null unless `settings.storeAddresses` is on, and cleared by a nightly
     * job once it is older than the retention window. What it buys is the
     * thing a hash cannot answer: whether four hundred clicks came from one
     * machine, which is what a business paying for traffic needs to know.
     */
    visitorIp: text("visitor_ip"),

    country: text("country"),
    region: text("region"),
    city: text("city"),
    /** desktop | mobile | tablet | bot */
    device: text("device"),
    browser: text("browser"),
    os: text("os"),
    /**
     * The site the click came from — the host, and only the host.
     *
     * `refererUrl` beside this held the whole referring address and was
     * read by nothing; it stopped being collected on 2026-09-27 and the
     * values were cleared, because the rest of a referring URL is the part
     * that carries a person and it sat outside both the retention window
     * and `/api/links/forget`. The column is still here, empty, so the
     * decision to drop it can be taken against a live instance rather than
     * in a migration written in a hurry.
     */
    referer: text("referer"),
    refererUrl: text("referer_url"),
    /** link | qr — a printed code and a pasted link are different campaigns. */
    trigger: text("trigger").notNull().default("link"),
    /** Which A/B destination this visitor was sent to. */
    variantUrl: text("variant_url"),
  },
  (t) => [
    index("clicks_link_idx").on(t.linkId, t.at),
    index("clicks_org_idx").on(t.organizationId, t.at),
    unique("clicks_click_id").on(t.clickId),
  ],
);

/**
 * Somebody who arrived through a link and then did something.
 *
 * The identity that makes attribution work past the first click: a person
 * signs up today and buys in March, and the sale belongs to the link that
 * brought them. Held by the business's own id for them, because ours means
 * nothing to the system reporting the sale.
 */
export const customers = links.table(
  "customers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The business's own id for this person. */
    externalId: text("external_id").notNull(),
    name: text("name"),
    email: text("email"),
    /** The click that brought them, and the link it was on. */
    clickId: text("click_id"),
    linkId: uuid("link_id"),
    /** The CRM contact, where the business has one for them. */
    contactId: uuid("contact_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("customers_org_idx").on(t.organizationId),
    unique("customers_external").on(t.organizationId, t.externalId),
  ],
);

/**
 * A lead or a sale, attributed to the link that started it.
 *
 * Two kinds in one table because they are the same shape and are always read
 * together: a funnel is clicks, then leads, then sales, and splitting them
 * would mean every report joining two tables to draw three numbers.
 */
export const events = links.table(
  "events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** lead | sale */
    kind: text("kind").notNull(),
    linkId: uuid("link_id"),
    customerId: uuid("customer_id"),
    clickId: text("click_id"),
    /** What the business called it: "Signed up", "Upgraded". */
    eventName: text("event_name").notNull(),
    /** Sales only. Integer cents, like every other figure in the product. */
    amountCents: integer("amount_cents"),
    currency: text("currency"),
    /**
     * What that was worth in the business's own money, fixed when it arrived.
     *
     * Every report here summed `amount_cents` straight, so a shop taking a
     * €100 sale and a $100 sale through this endpoint saw one revenue figure
     * of 200 — rendered in the business's currency, which is a number that was
     * never true in any currency. A link's revenue is the whole reason the
     * table exists.
     *
     * Fixed at the moment the conversion is recorded, which is the convention
     * every document in this product follows: an invoice carries the rate it
     * was raised at, so a later rate cannot restate what happened. Null where
     * the business has never priced that currency — the reader then counts the
     * figure at par, which is what it did for everything before this column.
     */
    rateMicro: integer("rate_micro"),
    /**
     * The business's own id for the sale.
     *
     * What stops a payment processor's retry counting a sale twice — the same
     * invoice arriving again finds the row rather than making a second one.
     */
    externalId: text("external_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [
    index("events_org_idx").on(t.organizationId, t.at),
    index("events_link_idx").on(t.linkId, t.at),
    unique("events_external").on(t.organizationId, t.kind, t.externalId),
  ],
);

/**
 * One row per business: how this module behaves for them.
 *
 * The tracking key lives here rather than in a platform-wide settings table,
 * because there is no such table and inventing one for a single string would
 * be a shared thing every module then has to agree about.
 */
export const settings = links.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * Sealed, shown once when it is issued, and never returned again.
   *
   * It authenticates a business's own back end when it reports a lead or a
   * sale. A key that can be read back is a key that leaks from a screen left
   * open; a business that loses theirs issues another.
   */
  trackingKey: text("tracking_key"),
  /**
   * How long a visitor stays recognisable, in days.
   *
   * The salt behind the visitor hash rotates on this window. Short means a
   * returning customer is counted twice; long means "unique visitors this
   * quarter" is a real number. Thirty days by default — a campaign is usually
   * shorter than that, and it is the figure most analytics products settle on.
   */
  visitorWindowDays: integer("visitor_window_days").notNull().default(30),
  /**
   * Whether the address itself is kept, and for how long.
   *
   * Off keeps only the hash, which is enough to count people. On also keeps
   * the address, which is what makes it possible to see that four hundred
   * clicks came from one machine — the thing a business needs when it is
   * paying for traffic and suspects it is not real.
   *
   * It is personal data in every market this is sold into, so it is a
   * deliberate choice with a retention period beside it rather than a column
   * that quietly fills up for ever.
   */
  storeAddresses: boolean("store_addresses").notNull().default(false),
  addressRetentionDays: integer("address_retention_days").notNull().default(30),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * Somewhere the business wants telling.
 *
 * The platform's job system is an extension point for us; a customer's own
 * systems cannot run our jobs. A webhook is the external answer: when a click
 * lands or a conversion fires, this instance calls a URL the business gave it,
 * signed with a secret this instance issued so the receiver can prove the
 * call came from here.
 *
 * The URL is checked against this server's own network before it is accepted
 * and again before every send — a customer-typed address is an outbound
 * request from our process, and `http://169.254.169.254/` asked from the
 * right place hands out credentials.
 */
export const webhooks = links.table(
  "webhooks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** Sealed, shown once when issued, and never returned again. */
    secret: text("secret").notNull(),
    /** Which of `click`, `lead`, `sale` this endpoint wants. */
    events: jsonb("events").$type<string[]>().notNull(),
    /**
     * Plain http, accepted knowingly.
     *
     * Refused by default: a webhook carrying business data over http is a
     * webhook anybody on the path can read. A business testing against its
     * own machine says so explicitly.
     */
    allowInsecure: boolean("allow_insecure").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("webhooks_org_idx").on(t.organizationId)],
);

/**
 * One attempt-set at telling them: what fired, what happened, what is next.
 *
 * The log is the feature. A webhook a business cannot see failing is a
 * webhook they find out about from their own missing data — so every send is
 * a row, with the last answer and the next attempt on it, until it is
 * delivered or given up on.
 */
export const webhookDeliveries = links.table(
  "webhook_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    webhookId: uuid("webhook_id").notNull(),
    /** click | lead | sale */
    event: text("event").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    /** pending | delivered | abandoned */
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
    /** The last HTTP status the endpoint answered, if it answered at all. */
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("webhook_deliveries_hook_idx").on(t.webhookId, t.createdAt),
  ],
);

/**
 * The salt behind the visitor hash, for one window.
 *
 * Keyed by the window a click falls in rather than by the day, so a business
 * that set thirty days recognises a returning visitor for thirty days. The
 * key is `<organization>:<window start>` — one business's salt is never
 * another's, or two instances of the same person would collide across
 * businesses on a shared host.
 *
 * Kept in the database rather than derived from a secret, so that deleting a
 * row is all it takes to make that window's hashes permanently unlinkable —
 * which is the only honest way to answer a request to be forgotten when what
 * you hold is a hash. A restart does not lose it, so the same people are not
 * silently counted twice on Tuesday.
 */
export const visitorSalts = links.table("visitor_salts", {
  window: text("window").primaryKey(),
  salt: text("salt").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
