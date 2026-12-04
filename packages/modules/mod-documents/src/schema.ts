import { organizations } from "@sentrello/db";
import {
  bigint,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "@sentrello/db/orm";

/**
 * This module's own tables, in their own Postgres schema.
 *
 * They lived in `public` until 24 September 2026, mixed in with core's
 * invoices and contacts. Sold as Storage; the package keeps the older name. The names were already prefixed, which
 * reads like a boundary and is not one: uninstalling has to be a single
 * statement against something Postgres enforces — DROP SCHEMA
 * storage CASCADE and this module's own migrations table — rather
 * than a hand-kept list of table names that goes stale the first time
 * somebody adds one and forgets.
 *
 * The move is additive: a fresh install creates them in `public` and moves
 * them in the same boot, on empty tables.
 */
export const storageSchema = pgSchema("storage");
const pgTable = storageSchema.table;

/**
 * Where a business keeps its files.
 *
 * This began as a certificate tracker — insurance, gas safety, a trade licence
 * — because paperwork that quietly expires is what costs a small business
 * money. That is still true, and expiry is still here. But a business that has
 * somewhere to put its insurance certificate has somewhere to put everything
 * else too, and asking them to keep the quote in Dropbox and the certificate
 * here is asking them to keep two filing systems.
 *
 * So: folders, uploads, previews, sharing — a file store, with expiry as a
 * property a document may carry rather than the reason the module exists.
 */
export const documentFolders = pgTable(
  "document_folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Null is the root. A folder inside itself is refused in code. */
    parentId: uuid("parent_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("document_folders_org_idx").on(t.organizationId, t.parentId),
    // Two folders with the same name in the same place are two folders nobody
    // can tell apart, and the one people file things into is a coin toss.
    // `nullsNotDistinct` because the root is `parent_id IS NULL`, and Postgres
    // treats every NULL as its own value by default — without it the one level
    // people use most is the one level with no uniqueness at all.
    unique("document_folders_unique_name")
      .on(t.organizationId, t.parentId, t.name)
      .nullsNotDistinct(),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Path under the instance's own files directory. Never a URL. */
    fileKey: text("file_key").notNull(),
    mimeType: text("mime_type"),
    sizeBytes: integer("size_bytes"),
    /** insurance | certificate | licence | contract | other */
    category: text("category").notNull().default("other"),
    /**
     * When this stops being valid. Null for things that do not expire, which
     * is most of them — a signed contract is not a certificate.
     */
    expiresOn: timestamp("expires_on"),
    /**
     * When somebody was last told this one is running out.
     *
     * Kept so the weekly digest does not become a daily one. Thirty emails
     * about the same certificate is how a person learns to filter mail from
     * their own software, and then misses the one that mattered.
     */
    expiryNotifiedAt: timestamp("expiry_notified_at"),
    /** Whose it is, when it belongs to a customer or supplier rather than us. */
    contactId: uuid("contact_id"),
    notes: text("notes"),
    /** The folder it sits in. Null is the root, where uploads land by default. */
    folderId: uuid("folder_id"),
    /** Who put it here, so a private folder has somebody to belong to. */
    uploadedBy: text("uploaded_by"),
    /**
     * Who is working on this file right now, and null when nobody is.
     *
     * One column rather than a table, because a lock has no history worth
     * keeping: it is held or it is not. While it is set, nobody but its
     * holder may replace the bytes, restore an older version over them, or
     * put the file in the trash — the three ways one person's afternoon
     * disappears under another's save. Reading, downloading and sharing are
     * untouched: a lock says "I am editing this", not "this is mine".
     *
     * Its holder can release it, and so can an administrator, because the
     * person who locked a file and then left for a fortnight is exactly the
     * case a lock nobody can lift turns into a support call.
     */
    lockedBy: text("locked_by"),
    uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
    /** Bumped by a rename, a move, or an edit of a text file in place. */
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    /**
     * Set when the document is in the trash; null while it is live.
     *
     * A soft column rather than a second table because a deleted file is the
     * same file — same folder history, same versions, same expiry — merely
     * out of sight, and restoring it must not have to reconstruct anything.
     * Every listing filters on this; the trash screen is the one place that
     * asks for the other half.
     */
    deletedAt: timestamp("deleted_at"),
    deletedBy: text("deleted_by"),
  },
  (t) => [
    index("documents_org_idx").on(t.organizationId),
    // The question the certificate half of this module exists to answer,
    // asked of the whole table.
    index("documents_org_expiry_idx").on(t.organizationId, t.expiresOn),
    // Opening a folder is the most common thing anybody does here.
    index("documents_org_folder_idx").on(t.organizationId, t.folderId),
  ],
);

/**
 * A link that hands one file to somebody who has no account.
 *
 * The alternative is what businesses actually do — email the certificate as an
 * attachment — which is a copy nobody can withdraw. A link can be revoked, can
 * expire on its own, and can carry a password for the ones that should not
 * travel on their own.
 *
 * The token is the whole credential, so it is long, random, compared in
 * constant time, and a wrong one is a 404 rather than a 403.
 */
export const documentShares = pgTable(
  "document_shares",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").notNull(),
    /**
     * SHA-256 of the token, hex — never the token itself. The token is the
     * whole credential, and a database read, a backup or a log line must not
     * hand out working links. The plaintext exists only in the URL, shown
     * once when the link is made.
     */
    tokenHash: text("token_hash").notNull(),
    /**
     * Argon2id, or null for a link that needs no password.
     *
     * Hashed even though it is a short-lived link to one file: people reuse
     * passwords, and a share password typed by a customer is often theirs.
     */
    passwordHash: text("password_hash"),
    expiresAt: timestamp("expires_at"),
    /**
     * `download` hands the file over; `view` only ever shows it in the
     * browser. What view-only honestly is: the bytes still travel — a
     * browser cannot render what it was not sent — but they arrive inline,
     * sandboxed, and never as an attachment, which is the difference between
     * letting somebody check a document and giving them a copy of it.
     */
    mode: text("mode").notNull().default("download"),
    /**
     * The link stops working after this many uses; null is unlimited. A view
     * counts the same as a download — either way the file was seen.
     */
    maxDownloads: integer("max_downloads"),
    downloadCount: integer("download_count").notNull().default(0),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("document_shares_org_idx").on(t.organizationId),
    index("document_shares_document_idx").on(t.documentId),
    // Looked up on every anonymous visit; without this it is a table scan.
    uniqueIndex("document_shares_token_hash_idx").on(t.tokenHash),
  ],
);

/**
 * A link that lets somebody outside the organization put a file in.
 *
 * The inverse of a share link, and the most exposed thing this module has —
 * an unauthenticated write endpoint — so every link is bounded from birth:
 * it expires, it takes at most so many files and so many bytes, and it can
 * be closed the moment it has done its job. The holder can add and nothing
 * else; what the folder already contains is never shown to them.
 *
 * The token is handled exactly like a share token: 32 random bytes, only
 * its SHA-256 kept, shown once at creation.
 */
export const documentUploadLinks = pgTable(
  "document_upload_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Where deposits land. Null is the root. */
    folderId: uuid("folder_id"),
    /**
     * What the business calls it — "March receipts", "Artwork from Kelly".
     * Shown on the public page, and copied into every activity line the
     * link produces, so its history still reads after the link is closed.
     */
    label: text("label").notNull(),
    /** SHA-256 of the token, hex — the same shape as a share's. */
    tokenHash: text("token_hash").notNull(),
    /**
     * Never null. A share link may reasonably live forever — it hands out
     * one known file — but an open-ended door for strangers to write
     * through is an open file drop, so every upload link has an end date
     * from the day it is made.
     */
    expiresAt: timestamp("expires_at").notNull(),
    maxFiles: integer("max_files").notNull().default(100),
    maxTotalBytes: bigint("max_total_bytes", { mode: "number" })
      .notNull()
      .default(1024 * 1024 * 1024),
    /**
     * Spent so far, counted in the database in the same statement that
     * checks the ceiling — two strangers racing for the last slot cannot
     * both take it.
     */
    fileCount: integer("file_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("document_upload_links_org_idx").on(t.organizationId),
    // Looked up on every anonymous visit; without this it is a table scan.
    uniqueIndex("document_upload_links_token_hash_idx").on(t.tokenHash),
  ],
);

/**
 * What happened to the files, written down as it happens.
 *
 * This log is read when something has gone wrong — a certificate nobody can
 * find, a payroll file downloaded by a link that should have been revoked —
 * so it is written where the thing happens and filterable by file, by person
 * and by date. It records what happens *to files*: uploads, downloads, edits,
 * renames, moves, deletions, links made, revoked and used. Sign-ins and
 * permission changes belong to the platform's own audit log, not here — one
 * fact, one log.
 *
 * The document's name is copied beside its id on purpose: the row this log
 * matters most for is the one whose document has since been deleted, and an
 * id pointing at nothing would read "somebody did something to something"
 * exactly when somebody is investigating. Same for the actor's name — a
 * member removed from the business must still be legible in its history.
 *
 * `actorId` null means nobody signed in did it: a share link being used by
 * whoever holds it. That is not a gap in the log — it is the single most
 * investigated line in it, and the visitor's address rides in `detail`.
 */
export const documentEvents = pgTable(
  "document_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** No foreign key: the log must outlive the document it is about. */
    documentId: uuid("document_id").notNull(),
    documentName: text("document_name").notNull(),
    action: text("action").notNull(),
    actorId: text("actor_id"),
    actorName: text("actor_name"),
    /** The particulars: a rename's from and to, a used link's id and caller. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at").defaultNow().notNull(),
  },
  (t) => [
    // The feed reads newest-first inside one organization; both filters the
    // screen offers narrow within this same order.
    index("document_events_org_at_idx").on(t.organizationId, t.at),
    // One file's history, which is the question an investigation asks.
    index("document_events_org_doc_idx").on(t.organizationId, t.documentId),
  ],
);

/**
 * The bytes a file used to be, kept when an edit replaces them.
 *
 * Not the reference's content-addressed store: our model is one blob per
 * `fileKey`, and every in-place edit already writes its new bytes under a
 * fresh key — the only thing that made edits destructive was deleting the
 * old key afterwards. So a version is simply the old row's key and size,
 * written down instead of thrown away. Restoring swaps keys; no bytes are
 * copied and no bytes are written, which is also why restoring is never
 * refused by the disk-full guard.
 *
 * Retention is the honest half of the feature on a self-hosted disk: what
 * is kept, for how long, and what prunes it lives in `retention.ts`, beside
 * the defaults and the reasons for them.
 */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").notNull(),
    /** Where the superseded bytes still sit, under the module's own root. */
    fileKey: text("file_key").notNull(),
    sizeBytes: integer("size_bytes"),
    /**
     * Who made the edit that retired these bytes, with the name copied in
     * for the same reason the activity log copies it: a removed member must
     * still be legible in the history they left behind.
     */
    replacedBy: text("replaced_by"),
    replacedByName: text("replaced_by_name"),
    replacedAt: timestamp("replaced_at").defaultNow().notNull(),
  },
  (t) => [
    // One file's history, newest first — the only way it is ever read.
    index("document_versions_doc_idx").on(
      t.organizationId,
      t.documentId,
      t.replacedAt,
    ),
  ],
);
