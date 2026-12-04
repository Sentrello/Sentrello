import { and, db, eq, inArray, lt } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import {
  documentEvents,
  documentShares,
  documentVersions,
  documents,
} from "./schema";
import { pathFor } from "./storage";

/**
 * What is kept, for how long, and what prunes it.
 *
 * Versions, trash and the activity log all consume the customer's own disk —
 * the same disk the full-disk guard stops uploads to at 90%. Retention kept
 * "for ever" would make the features that exist to protect their files the
 * thing that fills their machine, so each has a bound, a default a small
 * business never has to think about, and an environment variable for the
 * operator who wants different.
 *
 * Everything in this file only deletes. It runs on a schedule regardless of
 * entitlement — a lapsed licence stops the routes, but it must not stop the
 * trash draining or the disk being given back.
 */

const DAY = 86_400_000;

function bounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const set = Number(raw);
  if (Number.isFinite(set) && set >= min && set <= max) return Math.floor(set);
  return fallback;
}

/**
 * How many versions of one document are kept: the newest ten.
 *
 * Ten was chosen when the only thing that made versions was the in-place text
 * editor, capped at 1MB a save: a document's history topped out around 10MB,
 * invisible beside the files themselves.
 *
 * **That reasoning has expired.** Any file can be replaced in place now, so
 * ten versions of a 40MB scan is 400MB of somebody's disk for one document —
 * and the instances most likely to do it are the ones on the smallest
 * machines, scanning paperwork. Ten stays as the default because a business
 * that replaces a certificate once a year will never reach it, but the number
 * is worth knowing about rather than assuming: `SENTRELLO_STORAGE_KEEP_VERSIONS`
 * overrides it, up to 100, and zero turns the feature off. The window in
 * `keepVersionDays` bounds the other axis.
 */
export function keepVersions(): number {
  return bounded(process.env.SENTRELLO_STORAGE_KEEP_VERSIONS, 10, 0, 100);
}

/**
 * How long any version is kept at all: a year, then gone even within the
 * count. "What did the terms say in March" is a question a year answers;
 * bytes older than that are an archive, and archives are the operator's
 * backups, not this table. `SENTRELLO_STORAGE_VERSION_DAYS` overrides.
 */
export function versionDays(): number {
  return bounded(process.env.SENTRELLO_STORAGE_VERSION_DAYS, 365, 1, 3650);
}

/**
 * How long the trash holds a deletion open: thirty days, the window every
 * desktop's bin has taught people to expect. `SENTRELLO_STORAGE_TRASH_DAYS`
 * overrides.
 */
export function trashDays(): number {
  return bounded(process.env.SENTRELLO_STORAGE_TRASH_DAYS, 30, 1, 3650);
}

/**
 * How long the activity log reaches back: a year, matching the platform
 * audit log's own default. `SENTRELLO_STORAGE_EVENT_DAYS` overrides.
 */
export function eventDays(): number {
  return bounded(process.env.SENTRELLO_STORAGE_EVENT_DAYS, 365, 1, 3650);
}

/** Unlinks one stored key, tolerating bytes that are already gone. */
export async function unlink(fileKey: string): Promise<void> {
  const path = pathFor(fileKey);
  if (path)
    await Bun.file(path)
      .delete()
      .catch(() => {});
}

/**
 * Drop versions beyond the kept count or past the kept window — bytes first,
 * rows after, so a failure part-way leaves rows that a later run retries
 * rather than bytes nothing remembers.
 */
export async function pruneVersions(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - versionDays() * DAY);
  const keep = keepVersions();

  // The whole table, walked in one pass. On the instances this ships to the
  // versions table is thousands of rows, not millions, and a nightly job
  // reading it whole beats a window function nobody can debug at 3am.
  const rows = await db.select().from(documentVersions);

  // Newest first within a document, so "the first N are the kept N".
  rows.sort(
    (a, b) =>
      a.documentId.localeCompare(b.documentId) ||
      b.replacedAt.getTime() - a.replacedAt.getTime(),
  );

  const doomed: typeof rows = [];
  let current = "";
  let kept = 0;
  for (const row of rows) {
    if (row.documentId !== current) {
      current = row.documentId;
      kept = 0;
    }
    if (kept >= keep || row.replacedAt < cutoff) doomed.push(row);
    else kept += 1;
  }

  for (const row of doomed) await unlink(row.fileKey);
  if (doomed.length > 0) {
    await db.delete(documentVersions).where(
      inArray(
        documentVersions.id,
        doomed.map((r) => r.id),
      ),
    );
  }
  return doomed.length;
}

/**
 * Remove one document for good: its bytes, its versions' bytes, and every
 * row that points at any of it. The activity log is deliberately left — the
 * record that a file existed and was purged is the last thing an
 * investigation has once the file is gone.
 */
export async function purgeDocument(doc: {
  id: string;
  organizationId: string;
  fileKey: string;
}): Promise<void> {
  const versions = await db
    .select()
    .from(documentVersions)
    .where(
      and(
        eq(documentVersions.documentId, doc.id),
        eq(documentVersions.organizationId, doc.organizationId),
      ),
    );

  await unlink(doc.fileKey);
  for (const version of versions) await unlink(version.fileKey);

  await db
    .delete(documentVersions)
    .where(eq(documentVersions.documentId, doc.id));
  await db.delete(documentShares).where(eq(documentShares.documentId, doc.id));
  await db.delete(documents).where(eq(documents.id, doc.id));
}

/**
 * Purge everything that has sat in the trash past its window.
 *
 * `deleted_at < cutoff` is naturally false for the null of a live document,
 * so this touches only what somebody already deleted. The automatic purge is
 * not written to the activity log: the person's deletion already is, the
 * trash screen says what the window does, and a nightly line per file would
 * be machinery talking over people.
 */
export async function pruneTrash(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - trashDays() * DAY);
  const expired = await db
    .select()
    .from(documents)
    .where(lt(documents.deletedAt, cutoff));
  for (const doc of expired) await purgeDocument(doc);
  return expired.length;
}

/**
 * The activity log, on the platform's own sweep.
 *
 * This was a single unscoped `delete` over everything past the cutoff, run
 * from this module's nightly job. Two things were wrong with it and neither
 * was visible while it worked: it named no organisation, so it reached across
 * every business on the instance at once, and on a two-year-old install it
 * took a row lock on every row it was removing and held it for the length of
 * the transaction — the application waiting behind the job that was supposed
 * to be housekeeping.
 *
 * The platform does five hundred at a time against a wall-clock budget, per
 * organisation, and says out loud what is still owed. **Removed, never
 * emptied**: the detail is the record here — an activity row with what
 * happened taken out of it is not a lighter row, it is a row that cannot
 * answer the question it exists for.
 *
 * The window is still this module's, still `SENTRELLO_STORAGE_EVENT_DAYS`, and
 * still a year by default; it is read per sweep rather than at boot, so an
 * operator who changes it does not have to restart anything.
 *
 * The other two prunes stay here. Versions and the trash are **bytes on a
 * disk** as much as rows in a table, and the platform's engine deletes rows —
 * a version row swept out from under its file would leave the file behind for
 * ever, which is the disk this was all written to protect.
 */
export const EVENT_LOG: RetentionPolicy<typeof documentEvents> = {
  id: "documents-events",
  label: "Document activity",
  table: documentEvents,
  // Never null: an activity row is written about something that has already
  // happened, so every row is eligible once it is old enough.
  clock: documentEvents.at,
  window: () => ({ removeAfterDays: eventDays() }),
};

export function registerDocumentsRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(EVENT_LOG);
}

/** The nightly sweep: the bytes, as one job. */
export async function runRetention(now = new Date()): Promise<{
  versions: number;
  trashed: number;
}> {
  return {
    versions: await pruneVersions(now),
    trashed: await pruneTrash(now),
  };
}
