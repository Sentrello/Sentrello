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
  index,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema, as `workflows` and `mailbox` have. A table
 * called "records" is a word half this product would like.
 */
export const trash = pgSchema("trash");

/**
 * One deletion: what was deleted, by whom, and what became of it.
 *
 * The row outlives the copy it holds. `payload` is the record as it was, and
 * it is set to null the moment the deletion stops being undoable — restored,
 * purged at the end of the window, or erased on request — so the table is a
 * register of deletions rather than a cupboard of everything ever deleted.
 * What is left afterwards names no one: an entity, an id, two people and two
 * dates. That is the audit trail; the personal data is gone.
 *
 * Deliberately not a `deleted_at` column on each CRM table. The record is
 * really deleted, here and now, and every list, search, report, count, export
 * and timeline in Core stops seeing it because there is nothing left to see.
 * A hidden row that twenty read paths must each remember to filter is one
 * report away from showing somebody a record their business believes is gone.
 */
export const records = trash.table(
  "records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** contact | company | deal | task — the word the change feed uses. */
    entity: text("entity").notNull(),
    entityId: uuid("entity_id").notNull(),
    /**
     * The change-feed row this was taken from.
     *
     * Unique, and it is what makes capture idempotent: the sweep and the
     * in-process nudge both offer the same deletion and exactly one of them
     * writes it. It is also why a restored record that is deleted again gets
     * its own row rather than colliding with the first.
     */
    eventId: uuid("event_id").notNull(),
    /** What to call it on the screen. Personal data, so it goes with the rest. */
    label: text("label"),
    /** The record as it was. Null once this deletion can no longer be undone. */
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    /**
     * The rows that only existed because of it — notes, activities, tasks,
     * tags — lifted out with it so nothing about a deleted contact is left
     * lying in a list, and put back with it on a restore.
     */
    related:
      jsonb("related").$type<Record<string, Record<string, unknown>[]>>(),
    deletedAt: timestamp("deleted_at").notNull(),
    /** The platform user who deleted it. Nothing here invents an identity. */
    deletedBy: text("deleted_by"),
    /** When the copy stops existing: 30 days after the deletion. */
    expiresAt: timestamp("expires_at").notNull(),
    restoredAt: timestamp("restored_at"),
    restoredBy: text("restored_by"),
    purgedAt: timestamp("purged_at"),
    /** window | erasure — why the copy went, which is not the same question. */
    purgedFor: text("purged_for"),
  },
  (t) => [
    index("trash_records_org_idx").on(t.organizationId, t.deletedAt),
    unique("trash_records_event_once").on(t.eventId),
  ],
);
