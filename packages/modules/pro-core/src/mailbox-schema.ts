/*
 * Every row here says which organization owns it, and Postgres is told so.
 *
 * It was only ever a text column. Deleting an organization therefore left
 * this module's rows standing — invisible, because every query in the product
 * filters by organization, and so found only by the sweeps that walk every
 * row regardless: those pick orphans up, count them, and work on them for a
 * business that no longer exists. `ON DELETE CASCADE` makes
 * `DELETE FROM organizations` the whole of removing a business, and it reaches
 * this module's schema whether or not the module is loaded.
 */
import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema, for the same reason `workflows` has one:
 * "messages", "entries" and "connections" are words several other things in
 * this product would also like.
 */
export const mailbox = pgSchema("mailbox");

/**
 * The provider application a business registered, so nobody edits a file on a
 * server to connect a mailbox.
 *
 * Two rows per provider at most — a test one and a live one — with exactly one
 * of them switched on, the same shape Core uses for a card processor. The test
 * row exists because both providers have somewhere safe to point first: a
 * Microsoft test tenant, a Google app with test users on it. Flipping to live
 * is a decision somebody takes on a screen, and it is a different application
 * registration rather than the same one with a flag.
 *
 * The client secret is sealed. A hint — the last four — is what a screen gets
 * back, which is enough to recognise your own and useless to anybody else.
 */
export const apps = mailbox.table(
  "apps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** microsoft | google */
    provider: text("provider").notNull(),
    /** test | live */
    mode: text("mode").notNull().default("test"),
    clientId: text("client_id"),
    /** Sealed. Never returned by any route, in any shape. */
    clientSecret: text("client_secret"),
    secretHint: text("secret_hint"),
    /**
     * Which Microsoft directory to ask. `common` lets any work account in;
     * a business with its own tenant names it and nobody else's staff can
     * authorise against this application by accident. Unused by Google.
     */
    tenant: text("tenant"),
    /** Whether this is the registration new connections are made against. */
    enabled: boolean("enabled").notNull().default(false),
    lastTestedAt: timestamp("last_tested_at"),
    lastTestOk: boolean("last_test_ok"),
    lastTestMessage: text("last_test_message"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("mailbox_apps_org_idx").on(t.organizationId),
    unique("mailbox_apps_unique").on(t.organizationId, t.provider, t.mode),
  ],
);

/**
 * One person's mailbox, connected by that person.
 *
 * `userId` is the platform's own — the Users module issues the identity and
 * nothing here invents one. It is also the privacy boundary: a connection
 * belongs to the person whose mail it is, only they can make or break it, and
 * `visibility` is their decision about what colleagues may read.
 *
 * Nothing syncs until `enabled` is true, and the screen only offers that
 * button after a test has run and said which address it is about to read. A
 * mailbox quietly syncing into a shared CRM before anybody confirmed which
 * mailbox it was is the failure worth engineering against.
 */
export const connections = mailbox.table(
  "connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The platform user whose mailbox this is. */
    userId: text("user_id").notNull(),
    /** microsoft | google */
    provider: text("provider").notNull(),
    /** The address the provider says this is, from the test call. */
    address: text("address"),
    /** What the provider calls the person, for a screen. */
    label: text("label"),
    /** Sealed, both of them. */
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    expiresAt: timestamp("expires_at"),
    /**
     * The one-time value the provider hands back with the code.
     *
     * Written when somebody is sent off to authorise and cleared the moment
     * they come back. It is what stops an authorisation code obtained
     * somewhere else being exchanged against this row — the session says which
     * browser, and this says which attempt.
     */
    state: text("state"),
    /**
     * metadata | subject.
     *
     * The conservative answer is the default. `metadata` says a colleague sees
     * that mail was exchanged with this customer, when, and by whom — and not
     * one word of what it said. `subject` shares the subject line as well, and
     * is a choice the owner of the mailbox makes deliberately, on their own
     * connection, knowing who can read the CRM.
     */
    visibility: text("visibility").notNull().default("metadata"),
    enabled: boolean("enabled").notNull().default(false),
    /** new | ok | broken */
    status: text("status").notNull().default("new"),
    /**
     * Why it stopped, in words somebody can act on.
     *
     * The whole point of this column: a CRM quietly not syncing looks exactly
     * like a CRM with nothing to sync, and the person who would notice is the
     * one whose mailbox it is.
     */
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at"),
    lastSyncedAt: timestamp("last_synced_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("mailbox_connections_org_idx").on(t.organizationId, t.userId),
    index("mailbox_connections_due_idx").on(t.enabled, t.lastSyncedAt),
  ],
);

/**
 * One thing that happened between a person here and a contact there.
 *
 * Email and meetings in one table because they answer one question — what has
 * gone on with these people — and are read together on one timeline. The kind
 * is a column rather than a second table with the same six columns in it.
 *
 * **No bodies, ever.** Who, when, which way round, and the subject line. The
 * message itself stays at the provider, where the business's own retention and
 * legal hold already apply to it, and a link opens it there. That is the whole
 * storage decision and it is what makes this safe to ship self-hosted.
 *
 * **Only what matched a contact is here at all.** A message to a colleague, an
 * accountant or a spouse never reaches this table; the sync discards it in
 * memory. A CRM has no business holding it and a backup has no business
 * carrying it.
 */
export const entries = mailbox.table(
  "entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull(),
    /** Whose mailbox it came from, denormalised so a read needs one query. */
    userId: text("user_id").notNull(),
    /** The CRM contact it was matched to. */
    contactId: uuid("contact_id").notNull(),
    /** email | meeting */
    kind: text("kind").notNull(),
    /** The provider's own id, which is what makes a second sync a no-op. */
    externalId: text("external_id").notNull(),
    /** The provider's thread, so a conversation reads as one. */
    threadId: text("thread_id"),
    /** in | out, for email. Null for a meeting, which has no direction. */
    direction: text("direction"),
    /** The contact's address or the meeting organiser's. */
    address: text("address"),
    /** The subject line or the meeting title. Withheld by `visibility`. */
    subject: text("subject"),
    occurredAt: timestamp("occurred_at").notNull(),
    /** When a meeting ended. Null for email. */
    endsAt: timestamp("ends_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("mailbox_entries_contact_idx").on(
      t.organizationId,
      t.contactId,
      t.occurredAt,
    ),
    /**
     * Syncing the same window twice writes nothing the second time.
     *
     * Per contact as well as per message, because one meeting with two
     * customers in the room is two entries and one message to two of them is
     * two as well.
     */
    unique("mailbox_entries_once").on(
      t.connectionId,
      t.externalId,
      t.contactId,
    ),
  ],
);
