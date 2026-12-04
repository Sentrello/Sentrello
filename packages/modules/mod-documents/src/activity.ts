import { db } from "@sentrello/db";
import { documentEvents } from "./schema";

/**
 * Writing down what happened to a file, beside the code that did it.
 *
 * Written from code rather than a trigger for the same reason the platform's
 * feed is: a business rule buried in a trigger is invisible in review and
 * found a year later. Every mutating route calls this, and so do the two
 * reads an investigation actually asks about — downloads, and share links
 * being used by whoever holds them.
 *
 * What is deliberately not here: sign-ins and permission changes (the
 * platform's audit log owns those), previews (a folder of photographs fires
 * one request per thumbnail on every visit — logging them would bury the
 * lines this log exists for under screen-paint noise), and metadata edits
 * like a category or a note (nothing left the building and nothing moved).
 */

export type ActivityAction =
  | "uploaded"
  | "downloaded"
  | "edited"
  | "renamed"
  | "moved"
  | "copied"
  | "deleted"
  | "restored"
  | "purged"
  | "version.restored"
  | "share.created"
  | "share.revoked"
  | "share.downloaded"
  // The subject of these two is the upload link itself — its id and label
  // ride in the document columns, since there is no document yet and the
  // log has no foreign keys to mind. The deposits a link admits are plain
  // `uploaded` lines with the link and the caller's address in the detail.
  | "upload_link.created"
  | "upload_link.revoked";

/**
 * One line in the log. Awaited, not fired and forgotten: an access log with
 * silent holes is worthless on the day it is read, and the insert goes to
 * the same database the route has already spoken to.
 *
 * `actor: null` means nobody signed in did it — a share link being used.
 * The document's id and name are copied in rather than joined out, so the
 * line still reads after the document is gone.
 */
export async function recordActivity(event: {
  organizationId: string;
  action: ActivityAction;
  document: { id: string; name: string };
  actor: { id: string; name: string | null } | null;
  detail?: Record<string, unknown>;
}): Promise<void> {
  await db.insert(documentEvents).values({
    organizationId: event.organizationId,
    documentId: event.document.id,
    documentName: event.document.name,
    action: event.action,
    actorId: event.actor?.id ?? null,
    actorName: event.actor?.name ?? null,
    detail: event.detail ?? null,
  });
}
