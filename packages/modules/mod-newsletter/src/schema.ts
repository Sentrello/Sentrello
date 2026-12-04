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
 * Newsletter — rebuilt from the reference into our stack.
 *
 * Reverse engineered, not ported. The reference is a whole application: it owns its
 * own users, its own SMTP configuration, its own settings screen and its own
 * public site. Almost none of that belongs in a module here, because the
 * platform already owns identity, email, settings and the public shell. What
 * is left — and it is the actual product — is lists, subscribers, campaigns,
 * templates, and the counting of what happened to each message.
 *
 * Its own Postgres schema, the way the Shop has one. A module with thirty
 * tables in `public` makes the platform's own schema unreadable, and dropping
 * the module should be one statement rather than thirty.
 */
export const newsletter = pgSchema("newsletter");

/**
 * A mailing list.
 *
 * Single opt-in means somebody added to it is written to; double opt-in means
 * they are written to once, to ask, and not again until they say yes. The
 * distinction is not a preference — in several of the markets this product is
 * sold into it is the difference between marketing and an offence — so it is a
 * property of the list rather than a setting somewhere.
 */
export const lists = newsletter.table(
  "lists",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    /** public | private — whether it is offered on the subscribe page. */
    visibility: text("visibility").notNull().default("private"),
    /** single | double */
    optin: text("optin").notNull().default("single"),
    /**
     * Dead. Nothing writes it and nothing reads it.
     *
     * It was meant to be one word shown to subscribers on the public page and
     * in the confirmation email, and neither place ever showed it. What a
     * subscriber sees beside a list's name is its `description`, which is
     * rendered, editable, and does the same job — so this was a second
     * subscriber-facing string with no purpose the first one lacked.
     *
     * The column stays because dropping one from a shipped schema is not worth
     * the risk of it; the routes stopped accepting it on 2026-09-09.
     */
    tag: text("tag"),
    /**
     * Labels for the business's own filing, shown under the name in the list.
     *
     * Not the same as `tag` above, which is one word shown to subscribers.
     * These are internal: "internal", "team", "event" — how a business finds a
     * list among forty of them.
     */
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /**
     * Hidden from the lists screen, from campaigns and from public forms.
     *
     * Not deleted: an archived list keeps its subscribers and its history, and
     * comes back the moment somebody unarchives it. A list that is finished
     * with but not to be lost is the case this exists for, and deleting was
     * the only option before.
     */
    archived: boolean("archived").notNull().default(false),
    /**
     * Whether somebody joining this list also becomes a CRM contact.
     *
     * On the list rather than on a form, because the form is generated HTML
     * with nothing to hang a setting off — and because the honest question is
     * "should people on this list be in the book", which is a property of the
     * list. Off by default; inert where the CRM is not installed.
     */
    createContact: boolean("create_contact").notNull().default(false),
    /**
     * Whether the form asks for a name as well as an address.
     *
     * On by default, and worth being able to turn off: a one-field form is
     * the one people finish. It was hardcoded true, so the embed config said
     * "ask for a name" whatever the business wanted and the builder had
     * nothing to tell them about which of the two they had.
     *
     * A list that feeds the CRM keeps asking regardless — a contact with only
     * an address is the thin row the CRM screen warns about — so the decision
     * is only offered where it is real.
     */
    askName: boolean("ask_name").notNull().default(true),
    /**
     * The public identifier in this list's embed snippet.
     *
     * Not the row id: this is pasted into somebody's public HTML, and a value
     * that also addresses the row in our own API is one fewer layer between a
     * curious visitor and the rest of the table.
     */
    publicKey: text("public_key").notNull().unique(),
    /**
     * The sites allowed to show this list's form, as bare hosts.
     *
     * The same rule the CRM's forms follow, deliberately: two kinds of
     * embedded form on one platform with two cross-origin policies is a
     * difference nobody would predict and somebody would eventually rely on.
     */
    allowedOrigins: jsonb("allowed_origins")
      .$type<string[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_lists_org_idx").on(t.organizationId),
    // Two lists called "Customers" is two lists nobody can tell apart, and the
    // one somebody sends to is a coin toss.
    unique("newsletter_lists_unique_name").on(t.organizationId, t.name),
  ],
);

/**
 * Somebody who receives what is sent.
 *
 * Held apart from the CRM's contacts on purpose, and linked to one where there
 * is a match. A newsletter subscriber is very often not a customer — they gave
 * an email address on a website and nothing else — and putting them in the
 * book of customers would make every count of "how many customers do we have"
 * wrong. The link exists so a customer who subscribes is one person on two
 * screens rather than two people.
 */
export const subscribers = newsletter.table(
  "subscribers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name"),
    /** enabled | blocklisted */
    status: text("status").notNull().default("enabled"),
    /**
     * Anything else known about them, as a map.
     *
     * The reference's `attribs`, and the reason its segmentation works: a
     * business knows different things about different people, and a fixed set
     * of columns can only hold what we thought of.
     */
    attribs: jsonb("attribs")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    /** The CRM contact this person is, when they are one. */
    contactId: uuid("contact_id"),
    /**
     * Their own unguessable id, used in every link sent to them.
     *
     * Unsubscribing has to work from an email, with no account and no session.
     * The token is the credential, which is why it is not the row's id.
     */
    token: text("token").notNull(),
    /** Why they stopped, when they say. */
    unsubscribedReason: text("unsubscribed_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_subscribers_org_idx").on(t.organizationId, t.status),
    // The account page and the contact merge find a subscriber by contact.
    index("newsletter_subscribers_contact_idx").on(
      t.organizationId,
      t.contactId,
    ),
    unique("newsletter_subscribers_unique_email").on(t.organizationId, t.email),
    unique("newsletter_subscribers_unique_token").on(t.token),
  ],
);

/**
 * One person's standing on one list.
 *
 * The status lives here rather than on the subscriber, because it is per list:
 * somebody who leaves the offers list is very often still on the one that says
 * when the shop is shut, and treating "unsubscribed" as a property of the
 * person loses that distinction — and with it, their consent to the list they
 * did not leave.
 */
export const subscriptions = newsletter.table(
  "subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subscriberId: uuid("subscriber_id").notNull(),
    listId: uuid("list_id").notNull(),
    /** unconfirmed | confirmed | unsubscribed */
    status: text("status").notNull().default("unconfirmed"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_subs_list_idx").on(t.listId, t.status),
    index("newsletter_subs_subscriber_idx").on(t.subscriberId),
    unique("newsletter_subs_unique").on(t.subscriberId, t.listId),
  ],
);

/**
 * A saved answer to "who, among the people who can be written to".
 *
 * The reference's segmentation is an arbitrary SQL expression typed into a
 * screen and run by the database, and we refused to build that: it is an
 * injection surface, it exposes the schema, and the person who owns a mailing
 * list does not write SQL. This is the honest replacement — a structured
 * definition over the subscriber's own fields and `attribs`, compiled to a
 * parameterised query by `segments.ts`, never by the person typing.
 *
 * A segment only ever narrows. Consent — confirmed on a double opt-in list,
 * not unsubscribed, not blocklisted — is applied outside and after it, so no
 * definition, however written, can reach somebody who cannot be written to.
 */
export const segments = newsletter.table(
  "segments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The rule tree: `{ match: "all" | "any", rules: [...] }`. */
    definition: jsonb("definition")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_segments_org_idx").on(t.organizationId),
    // Two segments called "Sheffield customers" is a coin toss at send time,
    // the same reason lists carry this constraint.
    unique("newsletter_segments_unique_name").on(t.organizationId, t.name),
  ],
);

/**
 * The wrapper a campaign is sent inside.
 *
 * The reference stores a template and executes it. We store fields and a body,
 * and substitute a fixed, named set of placeholders — see `render.ts`. A
 * template language on a settings screen is a program somebody can write into
 * the mail this business sends, and the reference's own documentation warns
 * about exactly that.
 */
export const templates = newsletter.table(
  "templates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** campaign | transactional */
    kind: text("kind").notNull().default("campaign"),
    /**
     * The whole document, as HTML, with `{{ content }}` where the campaign's
     * own body goes.
     *
     * A template used to be three fields — a header, a footer and a colour —
     * which covers a letterhead and nothing else. Every design an email
     * actually needs is a table layout with the message somewhere inside it,
     * and no arrangement of "above" and "below" expresses that. So the
     * template is the page and the campaign is what fills the hole in it.
     */
    body: text("body").notNull().default(""),
    /**
     * The subject line, for transactional templates only.
     *
     * A campaign carries its own subject. A transactional template is sent by
     * a name rather than composed by a person, so it has to carry one.
     */
    subject: text("subject"),
    /**
     * Kept until the release after this one.
     *
     * Migration 0009 folded all three into `body`; nothing reads them now. The
     * columns stay one release so an instance that rolls a bundle back still
     * has its letterheads, and go in the release after.
     */
    header: text("header"),
    footer: text("footer"),
    accentColor: text("accent_color"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [index("newsletter_templates_org_idx").on(t.organizationId)],
);

/**
 * One send, to one or more lists.
 *
 * `toSend` and `sent` are counters rather than a query, because the sending job
 * runs in batches over minutes and the screen has to show progress while it
 * does. The truth is still `campaign_messages`: the counters are read, and the
 * rows are what decide whether somebody has already been written to.
 */
export const campaigns = newsletter.table(
  "campaigns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    subject: text("subject").notNull(),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    templateId: uuid("template_id"),
    /**
     * Narrows the campaign's lists to the people a segment matches.
     *
     * Beside the lists rather than instead of them: the lists carry the
     * consent, the segment only chooses among the consented.
     */
    segmentId: uuid("segment_id"),
    bodyHtml: text("body_html").notNull().default(""),
    /**
     * draft | scheduled | running | paused | finished | cancelled
     *
     * Paused is not decoration. A campaign to eleven thousand people that is
     * going out with the wrong link has to be stoppable in the middle, and
     * resumable once it is fixed.
     */
    status: text("status").notNull().default("draft"),
    /**
     * Why it paused, when it paused itself.
     *
     * A person pausing a campaign knows why. The sender stopping it after
     * the error threshold is reached does not get to explain in the status
     * column, and "paused" on its own sends somebody hunting through logs
     * for a mail server that stopped answering an hour ago.
     */
    pausedReason: text("paused_reason"),
    sendAt: timestamp("send_at"),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    toSend: integer("to_send").notNull().default(0),
    sent: integer("sent").notNull().default(0),
    /** Whether it is readable on the public archive once it has gone. */
    archive: boolean("archive").notNull().default(false),
    archiveSlug: text("archive_slug"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_campaigns_org_idx").on(t.organizationId, t.status),
    unique("newsletter_campaigns_unique_slug").on(t.archiveSlug),
  ],
);

/**
 * Which lists a campaign goes to.
 *
 * The campaign owns the row, and said so nowhere until 2026-09-28. There is
 * no `organization_id` here — the pair belongs to the campaign, which belongs
 * to the business — so the sweep that keyed every business table to
 * `organizations` on the 27th passed it over, and with no key to the campaign
 * either, closing a business deleted the campaigns and left the pairs: rows
 * pointing at a campaign id that resolves to nothing, reachable by no query
 * and invisible to any sweep that walks by organization.
 *
 * `listId` is deliberately not keyed. This is a sent campaign's own record of
 * who it went to, and a business that tidies an old list a year later must
 * not thereby rewrite what it sent last March. Unlike the campaign half, a
 * dangling `listId` is still reachable — the campaign is there to read it
 * from.
 */
export const campaignLists = newsletter.table(
  "campaign_lists",
  {
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    listId: uuid("list_id").notNull(),
  },
  (t) => [
    unique("newsletter_campaign_lists_unique").on(t.campaignId, t.listId),
  ],
);

/**
 * One message to one person: the row that stops it being sent twice.
 *
 * The whole reason sending is resumable. A job that crashes halfway through
 * eleven thousand emails and starts again from the top has written to five
 * thousand people twice, and there is no apology for that which works.
 */
export const campaignMessages = newsletter.table(
  "campaign_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id").notNull(),
    subscriberId: uuid("subscriber_id").notNull(),
    /** pending | sending | sent | failed | bounced */
    status: text("status").notNull().default("pending"),
    /**
     * When a pass took this row to send.
     *
     * A pass that dies mid-batch — a deploy, a crash, the kernel's OOM killer
     * — leaves its rows `sending`, and nothing else ever moves them. This is
     * how the next pass tells a row somebody is still working on from one
     * nobody ever will. Null on rows claimed before the column existed.
     */
    claimedAt: timestamp("claimed_at"),
    sentAt: timestamp("sent_at"),
    error: text("error"),
  },
  (t) => [
    index("newsletter_messages_campaign_idx").on(t.campaignId, t.status),
    // "Last email" on the account page: one person's newest message.
    index("newsletter_messages_subscriber_idx").on(t.subscriberId, t.sentAt),
    unique("newsletter_messages_unique").on(t.campaignId, t.subscriberId),
  ],
);

/**
 * That somebody opened it, and that somebody followed a link.
 *
 * The subscriber is nullable on purpose: a business can count reads without
 * recording who read, which is what privacy law in three of our four markets
 * expects to be possible. The setting decides; the tables allow both.
 */
export const campaignViews = newsletter.table(
  "campaign_views",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id").notNull(),
    subscriberId: uuid("subscriber_id"),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [index("newsletter_views_campaign_idx").on(t.campaignId)],
);

export const campaignClicks = newsletter.table(
  "campaign_clicks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id").notNull(),
    subscriberId: uuid("subscriber_id"),
    url: text("url").notNull(),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [index("newsletter_clicks_campaign_idx").on(t.campaignId)],
);

/**
 * Mail that came back.
 *
 * Recorded rather than acted on immediately: one bounce is a full mailbox and
 * five is an address that does not exist, and a business that blocklists on the
 * first has thrown away a customer over a holiday auto-reply.
 */
export const bounces = newsletter.table(
  "bounces",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subscriberId: uuid("subscriber_id").notNull(),
    campaignId: uuid("campaign_id"),
    /** soft | hard | complaint */
    kind: text("kind").notNull().default("soft"),
    /** Which provider told us. */
    source: text("source").notNull().default("manual"),
    detail: text("detail"),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [index("newsletter_bounces_subscriber_idx").on(t.subscriberId)],
);

/**
 * A subscriber's own request to see or erase what is held about them.
 *
 * The token that reaches this table is not the one in every campaign's footer
 * — that one is unsubscribe's, and it already travels inside click and view
 * tracking links in every message sent, which is more exposure than a
 * credential that can export or destroy a record should carry. This one is
 * generated per request, shown to nobody, hashed the moment it is made — the
 * same shape as a document share link — and reaches the subscriber only by
 * email, at the address already on file. Holding the footer link is enough to
 * ask; only the subscriber's own inbox can make the asking happen.
 *
 * The row outlives the request either way, holding nothing but a kind and a
 * timestamp: it is how the business can say when somebody asked and when it
 * was done, without keeping a second copy of what was exported or erased.
 */
export const privacyRequests = newsletter.table(
  "privacy_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subscriberId: uuid("subscriber_id").notNull(),
    /** export | erase */
    kind: text("kind").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    /** Null until the link is followed; set once, since the token is too. */
    confirmedAt: timestamp("confirmed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("newsletter_privacy_requests_subscriber_idx").on(t.subscriberId),
    unique("newsletter_privacy_requests_unique_hash").on(t.tokenHash),
  ],
);

/** How this business sends, and what it is willing to count. */
export const newsletterSettings = newsletter.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  fromName: text("from_name"),
  fromEmail: text("from_email"),
  /** What goes at the bottom of the public pages and the confirmation mail. */
  businessAddress: text("business_address"),
  /**
   * Counting, on by default — but counting only.
   *
   * How many people opened a campaign and how many followed a link is what
   * makes the next campaign better, and a business that has to find a switch
   * before it learns anything will never find it. So these two start on.
   */
  trackViews: boolean("track_views").notNull().default(true),
  trackClicks: boolean("track_clicks").notNull().default(true),
  /**
   * Whether a read or a click is tied to the person who made it.
   *
   * Off means the counts are kept and the identity is not. The reference calls
   * this anonymous tracking and it is the setting that lets a business measure
   * a campaign without keeping a record of who opened what.
   *
   * **This defaulted to `true`, and that was the wrong side of the line.** A
   * new instance recorded which named subscriber opened which campaign from
   * its first send, with nobody having chosen it — and the module's own
   * privacy note told the reader the opposite. A total is a measurement; a
   * row saying Amy opened this on Tuesday is a record about a person, and in
   * every market this is sold into that is a decision the business makes
   * rather than one we make for them. Migration 0013 moves the default and
   * deliberately leaves existing rows alone: a setting that changes itself
   * under an instance already sending is its own kind of surprise.
   */
  identifyTracking: boolean("identify_tracking").notNull().default(false),
  /** Whether sent campaigns are readable on a public page. */
  archiveEnabled: boolean("archive_enabled").notNull().default(false),
  /**
   * Whether we host a subscribe page listing every public list.
   *
   * On by default, because a business with no website of its own needs
   * somewhere to send people. Off is a real choice: a business that embeds a
   * form per list on its own site may not want a second page, on our domain,
   * listing everything it runs.
   */
  subscribePageEnabled: boolean("subscribe_page_enabled")
    .notNull()
    .default(true),
  /**
   * What to do about mail that comes back, per kind.
   *
   * One rule for all three was wrong and the reference is right to split them.
   * A soft bounce is a full mailbox and deserves patience; a hard bounce is an
   * address that does not exist and there is nothing to wait for; a complaint
   * is somebody pressing "this is spam", which is a legal signal in every
   * market this sells into and should be acted on the first time.
   *
   * Actions: none | unsubscribe | blocklist | delete.
   */
  bounceProcessing: boolean("bounce_processing").notNull().default(true),
  softBounceCount: integer("soft_bounce_count").notNull().default(5),
  softBounceAction: text("soft_bounce_action").notNull().default("none"),
  hardBounceCount: integer("hard_bounce_count").notNull().default(2),
  hardBounceAction: text("hard_bounce_action").notNull().default("blocklist"),
  complaintCount: integer("complaint_count").notNull().default(1),
  complaintAction: text("complaint_action").notNull().default("blocklist"),
  /**
   * The unsubscribe header mail clients read.
   *
   * Gmail and Outlook show a one-click unsubscribe when this is present, and
   * weigh its absence against a sender's reputation. Off is a choice a
   * business can make; it should not be the default.
   */
  listUnsubscribeHeader: boolean("list_unsubscribe_header")
    .notNull()
    .default(true),
  /**
   * What a subscriber may do about their own record, without asking.
   *
   * These are data-protection positions rather than preferences. The markets
   * this sells into give people a right to see what is held about them and to
   * have it deleted, and a business that turns these off is making a decision
   * it should have to make deliberately.
   */
  allowPreferences: boolean("allow_preferences").notNull().default(true),
  allowBlocklisting: boolean("allow_blocklisting").notNull().default(true),
  allowExport: boolean("allow_export").notNull().default(true),
  allowWipe: boolean("allow_wipe").notNull().default(true),
  /** Kept against a double opt-in, as evidence the person really asked. */
  recordOptinIp: boolean("record_optin_ip").notNull().default(false),
  /**
   * Addresses at these domains cannot subscribe, one per entry.
   *
   * The competitor's domain, a disposable-mail service, a domain that has only
   * ever sent trouble.
   */
  domainBlocklist: jsonb("domain_blocklist")
    .$type<string[]>()
    .notNull()
    .default([]),
  /** And if this is not empty, only these domains may. */
  domainAllowlist: jsonb("domain_allowlist")
    .$type<string[]>()
    .notNull()
    .default([]),
  /** Told when an import finishes, a campaign lands, or sending fails. */
  notifyEmails: jsonb("notify_emails").$type<string[]>().notNull().default([]),
  /**
   * The credential a machine sends transactional mail with, stored as its
   * SHA-256. Hashed rather than sealed because nothing ever needs to read it
   * back — it is shown once when made, and after that only compared. A stolen
   * backup holds a hash of a random 192-bit value, which is nothing.
   */
  transactionalKeyHash: text("transactional_key_hash"),
  /**
   * The signing key the bounce webhook verifies against, sealed like a mail
   * server's password. This one has to be readable — every incoming event is
   * checked against it — so it cannot be a hash.
   */
  bounceWebhookKey: text("bounce_webhook_key"),
  /**
   * Whether the database may be vacuumed at all, and how often.
   *
   * Off by default and deliberately a second step. Vacuuming is safe on a
   * small list and slow on a large one, and a button anybody can press without
   * having agreed to that is a button somebody presses at the worst moment.
   * Turning it on is the business saying it understands what it costs.
   */
  vacuumEnabled: boolean("vacuum_enabled").notNull().default(false),
  /** daily | weekly | monthly */
  vacuumInterval: text("vacuum_interval").notNull().default("weekly"),
  /** So the scheduled run knows whether it is due. */
  vacuumLastRunAt: timestamp("vacuum_last_run_at"),

  /**
   * How hard the sender pushes, beyond how many it takes at a time.
   *
   * A message rate keeps an instance under a provider's limit; an error
   * threshold stops a campaign that is failing rather than letting it burn
   * through eleven thousand addresses against a dead mail server.
   */
  messageRate: integer("message_rate").notNull().default(10),
  maxErrors: integer("max_errors").notNull().default(100),
  /**
   * How many go out in one pass of the job.
   *
   * A self-hosted instance on a small droplet sending eleven thousand emails
   * in one go is an instance that stops answering the phone. The default is
   * deliberately modest; a business on better hardware raises it.
   */
  batchSize: integer("batch_size").notNull().default(100),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

/**
 * The mail servers this module sends campaigns through.
 *
 * Deliberately separate from the platform's mail. Bulk marketing and
 * transactional mail want different senders: a campaign that draws complaints
 * should not be able to damage the reputation that carries password resets and
 * invoices, and the two are usually bought from different providers with
 * different rate limits and different from-domains. One shared server means a
 * bad send takes the whole instance's deliverability with it.
 *
 * Several rather than one, because that is how bulk sending is actually run —
 * a primary and a fallback, or a server per from-domain. Where more than one
 * claims the same from-address they are used in turn.
 *
 * Falls back to the platform's mail when none of these is enabled, so an
 * instance that has not thought about it still works.
 */
export const smtpServers = newsletter.table(
  "smtp_servers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    /**
     * A name a campaign can ask for by, when a business wants one send to go
     * a particular way.
     */
    name: text("name"),
    host: text("host").notNull(),
    port: integer("port").notNull().default(587),
    /** none | plain | login | cram */
    authProtocol: text("auth_protocol").notNull().default("plain"),
    username: text("username"),
    /**
     * Sealed with the module SDK's `seal`, never stored as typed.
     *
     * A database ends up in backups, on a replica, and in whatever a support
     * engineer is looking at. The password to somebody's mail server is the
     * one thing here worth stealing.
     */
    password: text("password"),
    /** Some servers refuse a HELO that is not a fully qualified name. */
    heloHost: text("helo_host"),
    /** off | starttls | tls */
    tls: text("tls").notNull().default("starttls"),
    /**
     * Off by default and it should stay off.
     *
     * Skipping the certificate check turns TLS into an encrypted conversation
     * with somebody who may not be the mail server. It exists because a real
     * business will meet a provider with a broken certificate one day.
     */
    skipTlsVerify: boolean("skip_tls_verify").notNull().default(false),
    maxConnections: integer("max_connections").notNull().default(10),
    idleTimeoutSeconds: integer("idle_timeout_seconds").notNull().default(15),
    waitTimeoutSeconds: integer("wait_timeout_seconds").notNull().default(5),
    retries: integer("retries").notNull().default(2),
    retryDelaySeconds: integer("retry_delay_seconds").notNull().default(5),
    /**
     * Addresses or domains routed through this server.
     *
     * Empty means it will carry anything. Where two servers name the same
     * entry, sending alternates between them.
     */
    fromAddresses: jsonb("from_addresses")
      .$type<string[]>()
      .notNull()
      .default([]),
    /** Headers added to every message this server sends. */
    customHeaders: jsonb("custom_headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [index("newsletter_smtp_org_idx").on(t.organizationId)],
);
