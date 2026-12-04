/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import { dayAfter, demandDate, demandDay } from "@sentrello/db/timezone";
import { dayFrom } from "@sentrello/db/timezone";
import "./classification";
import { clientIp } from "@sentrello/auth";
import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  at,
  db,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  isUuid,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { creditFor } from "@sentrello/db/credit";
import { dayIn, dayOf } from "@sentrello/db/day";
import { putAway } from "@sentrello/db/modules";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { RouteContext } from "@sentrello/module-sdk";
import {
  contentDisposition,
  defineMiddleware,
  defineModule,
  publicBodyLimit,
  rateLimit,
  scanForMalware,
  scannerAddress,
  scoreFor,
  uploadBodyLimit,
} from "@sentrello/module-sdk";
import { recordActivity } from "./activity";
import { isCategory } from "./categories";
import { diskFullMessage, diskState } from "./disk";
import { byUrgency, expiryOf } from "./expiry";
import { registerExpiryNotices } from "./expiry-notices";
import {
  type FolderRow,
  archivePath,
  canMove,
  descendants,
  pathTo,
  tree,
} from "./folders";
import { asTotal } from "./helpers";
import { registerDocumentsOnboarding } from "./onboarding";
import { registerDocumentsPersonalData } from "./personal-data";
import {
  purgeDocument,
  registerDocumentsRetention,
  runRetention,
  unlink,
} from "./retention";
import {
  documentEvents,
  documentFolders,
  documentShares,
  documentUploadLinks,
  documentVersions,
  documents,
} from "./schema";
import { sharePage, uploadPage } from "./share-page";
import { check, hashPassword, hashToken, newToken, rowMatches } from "./shares";
import {
  MAX_BYTES,
  MAX_EDITABLE_BYTES,
  isText,
  keyOrganization,
  maxArchiveBytes,
  orgSegment,
  pathFor,
  previewable,
  shownAs,
  store,
} from "./storage";
import { uniqueNames, zipStream } from "./zip";

/**
 * A contains-pattern for `ilike`, with the pattern characters escaped.
 *
 * `%` and `_` are wildcards to the database and punctuation to the person
 * typing. A search for "100%" must match the file called that, not every
 * file starting with 100.
 */
/**
 * What a scanner says about files somebody is trying to keep here.
 *
 * Every door that takes foreign bytes asks this, so the answer cannot differ
 * between them. It used to be inline on the public drop-off point alone, which
 * left an instance with scanning switched on refusing a stranger's file and
 * accepting the identical file from a signed-in person — a guard that answers
 * one half of its question and reports success.
 *
 * Two doors are deliberately NOT here. Copying a document re-stores bytes this
 * instance already holds and already checked, and saving an edit stores text
 * the signed-in person just typed into the browser. Neither is foreign, and
 * scanning them would be work bought for nothing.
 *
 * Opt-in: no `CLAMAV_HOST`, no scanner, `null`, and nothing anywhere behaves
 * differently. Where one is configured this fails CLOSED, on the shared SDK's
 * reasoning — an operator who turned scanning on did not turn on "unless the
 * scanner is down".
 *
 * A file too large to stream to the daemon is refused rather than waved
 * through. clamd's own default ceiling is 25MB and the per-file cap here is
 * 100MB, so "scanning is on" would otherwise be true of a small file and
 * quietly false of a big one, which is the shape of gap this exists to close.
 * `SENTRELLO_MAX_SCAN_BYTES` moves it for an operator who has raised
 * StreamMaxLength to match.
 *
 * Returns `null` when the files may be kept. Callers shape their own refusal:
 * this module answers three doors in JSON and one in HTML, and a helper that
 * built the response would have to know which.
 */
export interface ScanRefusal {
  /** `oversize` cannot be checked; `unavailable` could not be; `infected` was. */
  reason: "oversize" | "unavailable" | "infected";
  /** The file it was about, for a message that names the right one. */
  file: string;
  /** The ceiling in whole megabytes, for the oversize message. */
  limitMb: number;
}

export function maxScanBytes(): number {
  const set = Number(process.env.SENTRELLO_MAX_SCAN_BYTES);
  return Number.isFinite(set) && set > 0 ? set : 25 * 1024 * 1024;
}

export async function scanRefusal(files: File[]): Promise<ScanRefusal | null> {
  const scanner = scannerAddress();
  if (!scanner) return null;

  const ceiling = maxScanBytes();
  const limitMb = Math.floor(ceiling / 1024 / 1024);

  for (const file of files) {
    if (file.size > ceiling) {
      return { reason: "oversize", file: file.name, limitMb };
    }
    let clean: boolean;
    try {
      const body = new Uint8Array(await file.arrayBuffer());
      clean = (await scanForMalware(body, scanner.host, scanner.port)).clean;
    } catch {
      // Unreachable, timed out, or refused the stream. Fail closed.
      return { reason: "unavailable", file: file.name, limitMb };
    }
    if (!clean) return { reason: "infected", file: file.name, limitMb };
  }
  return null;
}

/** The same refusal as JSON, for the three doors that answer that way. */
export function scanRefusalJson(refusal: ScanRefusal): {
  body: { error: string };
  status: 400 | 413 | 503;
} {
  switch (refusal.reason) {
    case "oversize":
      return {
        body: {
          error: `files are checked before they are kept, and a file can be at most ${refusal.limitMb}MB for that check`,
        },
        status: 413,
      };
    case "unavailable":
      // 503 rather than 400: nothing is wrong with the request, and a client
      // that retries in a minute is doing the right thing.
      return {
        body: { error: "files cannot be checked right now, so none was kept" },
        status: 503,
      };
    case "infected":
      return {
        body: {
          error: `${refusal.file} did not pass a malware scan and was not kept`,
        },
        status: 400,
      };
  }
}

function likeContains(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch: string) => `\\${ch}`)}%`;
}

/**
 * The share a token names, via the unique index on the token's hash — an
 * anonymous request must cost one indexed read, not a scan of every share on
 * the instance. `rowMatches` then re-checks the match in constant time.
 */
async function shareByToken(token: string) {
  const [row] = await db
    .select()
    .from(documentShares)
    .where(eq(documentShares.tokenHash, hashToken(token)))
    .limit(1);
  return rowMatches(row, token) ? row : undefined;
}

/**
 * The live document a share points at, or nothing.
 *
 * A document in the trash answers through its links exactly as a revoked link
 * does — the same not-found an unknown token gets — and restoring it brings
 * them back as they were. The links are kept rather than deleted on the way
 * in, so that the undo really is one; the check is here, at the door, because
 * a link minted in the instant between somebody's read and the move to the
 * trash would otherwise outlive the deletion it raced.
 */
async function sharedDocument(share: {
  documentId: string;
  organizationId: string;
}) {
  const [row] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, share.documentId),
        eq(documents.organizationId, share.organizationId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  return row;
}

/** Every folder in the organization. The tree is small; the walks need it whole. */
async function foldersOf(orgId: string): Promise<FolderRow[]> {
  return db
    .select({
      id: documentFolders.id,
      name: documentFolders.name,
      parentId: documentFolders.parentId,
    })
    .from(documentFolders)
    .where(eq(documentFolders.organizationId, orgId));
}

/** The person behind a session, as the activity log writes them down. */
function actorOf(session: {
  user: { id: string; name?: string | null; email?: string | null };
}): { id: string; name: string | null } {
  return {
    id: session.user.id,
    name: session.user.name || session.user.email || null,
  };
}

/** What the log calls the place a file sits when it sits in no folder. */
function folderLabel(rows: FolderRow[], id: string | null): string {
  return id
    ? (rows.find((f) => f.id === id)?.name ?? "a folder")
    : "All documents";
}

/**
 * A `from`/`to` query value, as a day.
 *
 * Both halves used to be local to this file — an `endOfDay` copied into four
 * modules, and a parser that answered `undefined` to anything it could not
 * read, so a mistyped `to` quietly widened the list rather than saying
 * anything. `demandDay` and `dayAfter` are the shared pair: they read the day
 * named at the front of the value, and a date that is not a date is a 400.
 */
const dayParam = (raw: string | undefined) =>
  raw ? demandDay(raw) : undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id from the path, or null.
 *
 * The router types a parameter as possibly missing, and anything that is not a
 * uuid is not one of ours: asking Postgres to compare `nonsense` against a
 * uuid column is an error rather than a miss, and would turn a mistyped link
 * into a 500.
 */
function idFrom(c: RouteContext, name = "id"): string | null {
  const value = c.req.param(name);
  return value && UUID.test(value) ? value : null;
}

/**
 * One live document, or nothing — never another organization's, and never
 * one in the trash: to every route but the trash's own, a trashed file has
 * stopped existing.
 */
async function documentIn(orgId: string, id: string | null) {
  if (!id) return undefined;
  const [row] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, id),
        eq(documents.organizationId, orgId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  return row;
}

/**
 * What to call the people holding locks, in one query rather than per row.
 *
 * Read live from the user table rather than copied onto the document the way
 * the activity log copies an actor's name. The two are different jobs: the
 * log is history and has to stay legible after somebody leaves, while a lock
 * is about right now, and right now the person is still a member.
 */
async function namesFor(ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.user)
    .where(inArray(schema.user.id, wanted));
  return new Map(
    rows.map((r) => [r.id, r.name || r.email || "somebody else"] as const),
  );
}

/**
 * Whose file this is right now, when it is not the person asking.
 *
 * Null means nobody else is in it — either it is unlocked, or the lock is
 * this caller's own. Every write that replaces or removes the bytes asks
 * this; reading, downloading and sharing never do, because a lock says "I am
 * editing this", not "this is mine".
 *
 * Deliberately not a permission check. An administrator holds every grant
 * this module has and is still refused, because the question a lock answers
 * — is anybody else in this right now — is not one a role can know.
 */
async function heldByAnother(
  document: { lockedBy: string | null },
  session: { user: { id: string } },
): Promise<string | null> {
  if (!document.lockedBy || document.lockedBy === session.user.id) return null;
  const names = await namesFor([document.lockedBy]);
  return names.get(document.lockedBy) ?? "somebody else";
}

/** What a refused write says, in the words the person can act on. */
function lockedMessage(holder: string): string {
  return `${holder} has this file open. Ask them to release it, or have an administrator release it for you.`;
}

/**
 * Whoever is holding each row, named, for a screen that has to say so.
 *
 * `lockedByMe` rides along because the screen's one button is either Lock or
 * Release depending on the answer, and the browser has no idea who is signed
 * in — a Release button shown to somebody who will be refused is a button
 * that lies.
 */
async function withHolders<T extends { lockedBy: string | null }>(
  rows: T[],
  me: string,
): Promise<(T & { lockedByName: string | null; lockedByMe: boolean })[]> {
  const names = await namesFor(rows.map((r) => r.lockedBy));
  return rows.map((row) => ({
    ...row,
    lockedByName: row.lockedBy ? (names.get(row.lockedBy) ?? null) : null,
    lockedByMe: row.lockedBy === me,
  }));
}

/**
 * The customer each file belongs to, by name.
 *
 * `contactId` had been on a document since the module was written — "a document
 * attaches to the customer it belongs to" is in the published documentation —
 * and nothing in the product could set it or show it. The column was reachable
 * only by a caller writing its own multipart request. This is the display half;
 * `/api/documents/contacts` is the picker's.
 *
 * One query for the page rather than a join, because the listing is already
 * sorted, filtered and paged in TypeScript and a join would have to survive all
 * three. Only the ids on the rows in hand are looked up.
 */
async function withCustomers<T extends { contactId: string | null }>(
  orgId: string,
  rows: T[],
): Promise<(T & { contactName: string | null })[]> {
  const ids = [...new Set(rows.map((r) => r.contactId).filter(Boolean))];
  if (ids.length === 0) {
    return rows.map((row) => ({ ...row, contactName: null }));
  }
  const found = await db
    .select({ id: schema.contacts.id, name: schema.contacts.name })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, orgId),
        inArray(schema.contacts.id, ids as string[]),
      ),
    );
  const byId = new Map(found.map((c) => [c.id, c.name]));
  return rows.map((row) => ({
    ...row,
    contactName: row.contactId ? (byId.get(row.contactId) ?? null) : null,
  }));
}

/** The trash-side twin: one of ours, and deleted — the restore/purge lookup. */
async function trashedIn(orgId: string, id: string | null) {
  if (!id) return undefined;
  const [row] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, id),
        eq(documents.organizationId, orgId),
        isNotNull(documents.deletedAt),
      ),
    )
    .limit(1);
  return row;
}

/**
 * How long a document's name may be.
 *
 * The same 120 a folder has used since it was written, where only folders got it.
 *
 * The name reaches a `Content-Disposition` header on every download, so the
 * reported reason was that an unbounded one breaks that document's download for
 * ever — a header the runtime refuses is a permanent 500, because the name is
 * stored. **That did not reproduce**: Bun served a 5,000-character disposition
 * without complaining, and the test written around the 500 passed with this bound
 * taken out.
 *
 * It stays for the reasons that hold. A proxy in front of an instance may have its
 * own header limit, and a name a stranger supplies through a public upload link
 * has no business being unbounded in a column.
 */
const MOST_NAME = 120;

/**
 * Write the bytes, then the row — and take the bytes back if the row fails.
 *
 * `store()` has to run before the insert, because the row carries the key it
 * returns. If the statement after it throws — a constraint, a disconnect, a
 * foreign key — the bytes are already on disk and nothing names them. Nothing in
 * this module ever reads the files directory, `retention.ts` only ever walks rows,
 * so an orphan is permanent and still counts against the disk guard that refuses
 * uploads at 90%.
 *
 * So the key comes back out again on the way out. A process killed between the two
 * still orphans, which only a reconcile sweep would catch; this is the failure that
 * actually happens.
 */
/* Exported for its own test: the point is the bytes going back, which only a
 * failing write shows. */
export async function withStoredBytes<T>(
  key: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    await unlink(key);
    throw error;
  }
}

/** A folder id from a request: null for the root, undefined if it is not ours. */
async function folderFrom(
  orgId: string,
  value: unknown,
): Promise<string | null | undefined> {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  /*
   * A uuid column answers a malformed value with an error, not an empty row.
   *
   * So `folderId=abc` was a 500 and a screen saying something went wrong, where
   * this function is written to return "no such folder" and the caller turns that
   * into a 400. `isUuid` is imported two dozen lines from here for exactly this
   * reason, with the explanation beside it, and this was the one lookup that did
   * not use it — on `folderId` for an upload and on `parentId` for a folder,
   * because every caller comes through here.
   */
  if (!isUuid(value)) return undefined;
  const [row] = await db
    .select({ id: documentFolders.id })
    .from(documentFolders)
    .where(
      and(
        eq(documentFolders.id, value),
        eq(documentFolders.organizationId, orgId),
      ),
    )
    .limit(1);
  return row ? row.id : undefined;
}

export default defineModule({
  id: "documents",
  tier: "module",
  requires: ["crm"],
  // Without this the host never creates the tables: the module loads, and
  // every request against it fails on a relation that does not exist.
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_documents",
  },
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "documents",
      table: documents,
      contact: documents.contactId,
      organization: documents.organizationId,
      one: "document",
      onDelete: "unlink",
    });
    /*
     * How much a stranger may post, on the two doors a stranger reaches.
     *
     * The share page takes a password — a few bytes — and the upload link takes
     * a file, so the two cannot share a number. The upload's is the module's own
     * per-file limit with room for the multipart envelope around it, which means
     * an oversized file is refused by the limit the product states rather than by
     * whatever the runtime happens to default to. Counted off the stream rather
     * than taken from `content-length`, which is a claim by the sender.
     */
    ctx.app.use("/documents/shared/*", publicBodyLimit());
    ctx.app.use(
      "/documents/upload/*",
      publicBodyLimit(MAX_BYTES + 1024 * 1024),
    );

    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does these endpoints should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * The share page at /documents/shared/:token is deliberately not gated:
     * the person opening it is whoever the business sent the link to, and a
     * billing lapse must not snatch a file back out of their hands.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "documents" })) return c.notFound();
      await next();
    });

    registerDocumentsOnboarding(ctx);
    registerDocumentsPersonalData(ctx);

    ctx.registerNav({
      id: "documents",
      /*
       * Sold and shown as Storage. The module id stays `documents`, because it
       * is on every licence issued and names every bundle on disk — the label is
       * what a person reads, the id is what the machinery matches on, and the
       * two were always allowed to differ.
       */
      label: "Storage",
      order: 26,
      group: "Work",
      icon: "files",
      requires: { documents: ["read"] },
    });
    /**
     * What Documents has to say on the dashboard.
     *
     * Expiry is the whole reason this module keeps dates: an insurance
     * certificate that lapsed three weeks ago is a business that cannot legally
     * work, and the only thing that would have said so is a screen nobody
     * opened. So it goes where everybody looks.
     */
    /*
     * Documents by name, which is the only thing anybody remembers about a
     * file. The category comes along under it, because "the insurance one" and
     * "the certificate" are how people actually refer to them.
     */
    ctx.registerSearch({
      requires: { documents: ["read"] },
      find: async ({ organizationId, q, limit }) => {
        const term = likeContains(q);
        const rows = await db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, organizationId),
              isNull(documents.deletedAt),
              ilike(documents.name, term),
            ),
          )
          .limit(limit);
        return rows.map((row) => ({
          kind: "Document",
          title: row.name,
          subtitle: row.category,
          opens: { moduleId: "documents", recordId: row.id },
          score: scoreFor(q, row.name),
        }));
      },
    });

    ctx.registerSummary({
      id: "documents",
      label: "Storage",
      icon: "files",
      opens: "documents",
      requires: { documents: ["read"] },
      load: async (organizationId) => {
        /*
         * `at()`, because this is a raw template.
         *
         * Drizzle binds a `Date` correctly when it can see the column;
         * inside a `sql` template it cannot, and the driver is handed a
         * Date with no type and throws before Postgres sees the query. The
         * whole panel threw, on every instance with Storage, since the day
         * it was written — a dashboard card that errors rather than a
         * figure that is wrong, which is why nothing caught it: the card
         * simply was not there.
         */
        /*
         * Expired means the day has gone, not that midnight has.
         *
         * `expiresOn` names a day and is held as midnight UTC, so `< now()`
         * counted a certificate valid through today among the expired — from one
         * second past midnight, and from the evening before west of Greenwich.
         * The same rule as the nightly notice, which is the other half of this
         * figure and has to agree with it.
         */
        const day = dayIn(new Date(), await timezoneFor(organizationId));
        const today = at(day);
        // Thirty days on from the business's today, inclusive: the list's
        // "expiring" rule, which this count has to agree with.
        const soon = at(new Date(day.getTime() + 30 * 24 * 60 * 60 * 1000));
        const [row] = await db
          .select({
            held: sql<number>`count(*)::int`,
            expiring: sql<number>`count(*) filter (
              where ${documents.expiresOn} is not null
                and ${documents.expiresOn} >= ${today}
                and ${documents.expiresOn} <= ${soon}
            )::int`,
            expired: sql<number>`count(*) filter (
              where ${documents.expiresOn} is not null
                and ${documents.expiresOn} < ${today}
            )::int`,
            bytes:
              sql<number>`coalesce(sum(${documents.sizeBytes}), 0)::bigint`.mapWith(
                asTotal,
              ),
          })
          .from(documents)
          // The trash is out of every figure: "files held" is what a person
          // sees on the screen, and a deleted file is not held in any sense
          // they mean. Its disk use shows in the disk line, which asks the
          // filesystem rather than this table.
          .where(
            and(
              eq(documents.organizationId, organizationId),
              isNull(documents.deletedAt),
            ),
          );

        // The dashboard is where everybody looks, so the disk speaks up
        // here first — while deleting something still fixes it quietly.
        const disk = await diskState();

        return [
          { label: "Files held", value: row?.held ?? 0, kind: "count" },
          {
            label: "Expiring within a month",
            value: row?.expiring ?? 0,
            kind: "count",
            tone: (row?.expiring ?? 0) > 0 ? "bad" : "plain",
          },
          {
            label: "Already expired",
            value: row?.expired ?? 0,
            kind: "count",
            tone: (row?.expired ?? 0) > 0 ? "bad" : "plain",
          },
          {
            label: "Taking up",
            value: `${Math.round(Number(row?.bytes ?? 0) / 1_000_000)} MB`,
            kind: "text",
          },
          ...(disk
            ? [
                {
                  label: "Disk",
                  value:
                    disk.state === "full"
                      ? `${disk.usedPercent}% full — uploads paused`
                      : `${disk.usedPercent}% full`,
                  kind: "text" as const,
                  tone:
                    disk.state === "ok" ? ("plain" as const) : ("bad" as const),
                },
              ]
            : []),
        ];
      },
    });

    for (const p of ["read", "create", "update", "delete"]) {
      ctx.registerPermission(`documents:${p}`);
    }

    registerDocumentsRetention(ctx);

    /**
     * The nightly sweep that keeps versions and the trash bounded — what is
     * kept, for how long, and why lives in `retention.ts`. The activity log is
     * the platform's now; this one is the half that also frees bytes.
     *
     * Deliberately not re-checked against the licence: pruning only ever
     * deletes, and a lapsed licence stops the routes but must not stop the
     * trash draining or the disk being given back. At boot as well, so a
     * long-stopped instance catches up before its schedule comes round.
     */
    // The expiry digest, which is the whole point of holding an expiry date.
    registerExpiryNotices(ctx);

    ctx.registerJob({
      name: "retention",
      cron: "40 3 * * *",
      runAtBoot: true,
      handler: () => runRetention(),
    });

    // --- folders --------------------------------------------------------------

    ctx.app.get(
      "/api/documents/folders",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        return c.json({ folders: tree(await foldersOf(orgId)) });
      },
    );

    ctx.app.post(
      "/api/documents/folders",
      requireSession(),
      requirePermission({ documents: ["create"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const body = (await c.req.json().catch(() => ({}))) as {
          name?: unknown;
          parentId?: unknown;
        };

        const name = asText(body.name, "name").trim().slice(0, 120);
        if (!name) return c.json({ error: "a name is required" }, 400);
        // A name with a slash in it reads as a path, and would come out of an
        // archive as two folders nobody created.
        if (name.includes("/")) {
          return c.json({ error: "a folder name cannot contain /" }, 400);
        }

        const parentId = await folderFrom(orgId, body.parentId);
        if (parentId === undefined) {
          return c.json({ error: "no such folder" }, 400);
        }

        try {
          const [folder] = await db
            .insert(documentFolders)
            .values({ organizationId: orgId, name, parentId })
            .returning();
          return c.json({ folder }, 201);
        } catch {
          // The unique constraint is the real guard, and it is scoped so that
          // two folders of the same name in different places are still fine.
          return c.json({ error: "a folder here already has that name" }, 409);
        }
      },
    );

    /** Rename, or move somewhere else in the tree. */
    ctx.app.patch(
      "/api/documents/folders/:id",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = idFrom(c);
        const body = (await c.req.json().catch(() => ({}))) as {
          name?: unknown;
          parentId?: unknown;
        };

        const rows = await foldersOf(orgId);
        if (!id || !rows.some((f) => f.id === id)) {
          return c.json({ error: "not found" }, 404);
        }

        const patch: Record<string, unknown> = {};
        if (body.name !== undefined) {
          const name = asText(body.name, "name").trim().slice(0, 120);
          if (!name) return c.json({ error: "a name is required" }, 400);
          if (name.includes("/")) {
            return c.json({ error: "a folder name cannot contain /" }, 400);
          }
          patch.name = name;
        }
        if (body.parentId !== undefined) {
          const parentId = await folderFrom(orgId, body.parentId);
          if (parentId === undefined) {
            return c.json({ error: "no such folder" }, 400);
          }
          if (!canMove(rows, id, parentId)) {
            return c.json({ error: "a folder cannot go inside itself" }, 400);
          }
          patch.parentId = parentId;
        }
        if (Object.keys(patch).length === 0) {
          return c.json({ error: "nothing to change" }, 400);
        }

        try {
          const [folder] = await db
            .update(documentFolders)
            .set(patch)
            .where(
              and(
                eq(documentFolders.id, id),
                eq(documentFolders.organizationId, orgId),
              ),
            )
            .returning();
          return c.json({ folder });
        } catch {
          return c.json({ error: "a folder there already has that name" }, 409);
        }
      },
    );

    /**
     * Delete a folder.
     *
     * Refused while anything is inside it unless the caller says otherwise.
     * Deleting a folder is one click; deleting a folder and forty documents
     * because it had a subfolder somebody forgot about is a support call.
     */
    ctx.app.delete(
      "/api/documents/folders/:id",
      requireSession(),
      requirePermission({ documents: ["delete"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = idFrom(c);
        const rows = await foldersOf(orgId);
        if (!id || !rows.some((f) => f.id === id)) {
          return c.json({ error: "not found" }, 404);
        }

        const ids = descendants(rows, id);
        const held = await db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, orgId),
              inArray(documents.folderId, ids),
            ),
          );

        // What the folder holds *to the person looking at it*: a document
        // already in the trash still references its folder, but an "empty"
        // folder refusing to delete over invisible contents is a haunting.
        const live = held.filter((d) => d.deletedAt === null);

        const recursive = c.req.query("recursive") === "true";
        if (!recursive && (live.length > 0 || ids.length > 1)) {
          return c.json(
            {
              error: "that folder is not empty",
              documents: live.length,
              folders: ids.length - 1,
            },
            409,
          );
        }

        const folderName = folderLabel(rows, id);
        const session = c.get("session");
        // The same refusal a single file's delete makes: a folder is not a
        // way round somebody else's lock.
        for (const doc of live) {
          const holder = await heldByAnother(doc, session);
          if (holder) return c.json({ error: lockedMessage(holder) }, 423);
        }
        for (const doc of live) {
          // One line per document, not one for the folder: the question this
          // log answers is asked about a file, and a file that vanished with
          // its folder must still have an answer.
          await recordActivity({
            organizationId: orgId,
            action: "deleted",
            document: { id: doc.id, name: doc.name },
            actor: actorOf(session),
            detail: { withFolder: folderName },
          });
        }
        if (held.length > 0) {
          // The folders go; what they held goes to the trash, refiled at the
          // root because the shelves it sat on no longer exist. A document
          // already in the trash keeps its place there and merely loses the
          // vanished folder. Bytes are freed by purge or the trash window,
          // never here.
          await db
            .update(documents)
            .set({ folderId: null })
            .where(
              inArray(
                documents.id,
                held.map((d) => d.id),
              ),
            );
          if (live.length > 0) {
            await db
              .update(documents)
              // And the lock goes with it, as it does for one file.
              .set({
                deletedAt: new Date(),
                deletedBy: session.user.id,
                lockedBy: null,
              })
              .where(
                inArray(
                  documents.id,
                  live.map((d) => d.id),
                ),
              );
          }
          // Their links fall silent with them and come back on a restore;
          // see `sharedDocument`.
        }
        await db
          .delete(documentFolders)
          .where(
            and(
              eq(documentFolders.organizationId, orgId),
              inArray(documentFolders.id, ids),
            ),
          );
        // Any upload link aimed at these folders closes with them — a link
        // into a place that no longer exists must not quietly file
        // strangers' uploads somewhere nobody asked for.
        await db
          .delete(documentUploadLinks)
          .where(
            and(
              eq(documentUploadLinks.organizationId, orgId),
              inArray(documentUploadLinks.folderId, ids),
            ),
          );

        return c.json({
          ok: true,
          folders: ids.length,
          documents: live.length,
        });
      },
    );

    // --- browsing -------------------------------------------------------------

    /**
     * What is in a folder — or, with `q`, what matches anywhere.
     *
     * Sorted by expiry urgency at the root and by name inside a folder. The
     * root is where somebody lands without being asked to, and the only reason
     * to open this module unprompted is to find out what is about to lapse;
     * inside a folder they came looking for a particular file, and alphabetical
     * is how a person scans for one.
     */
    ctx.app.get(
      "/api/documents",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const warnWithinDays = Number(c.req.query("warnWithinDays") ?? 30);
        const query = (c.req.query("q") ?? "").trim();
        const folders = await foldersOf(orgId);

        const folderId = c.req.query("folderId") ?? null;
        if (folderId && !folders.some((f) => f.id === folderId)) {
          return c.json({ error: "no such folder" }, 404);
        }

        const rows = await db
          .select()
          .from(documents)
          .where(
            query
              ? and(
                  eq(documents.organizationId, orgId),
                  isNull(documents.deletedAt),
                  ilike(documents.name, likeContains(query)),
                )
              : and(
                  eq(documents.organizationId, orgId),
                  isNull(documents.deletedAt),
                  folderId
                    ? eq(documents.folderId, folderId)
                    : isNull(documents.folderId),
                ),
          );

        // Today where the business is, or a certificate good through today
        // showed as expired from the evening before, west of Greenwich.
        const withExpiry = byUrgency(rows, {
          now: dayIn(new Date(), await timezoneFor(orgId)),
          warnWithinDays: Number.isFinite(warnWithinDays) ? warnWithinDays : 30,
        });

        /**
         * The list machinery's contract on top of what this route always
         * took: `sort`/`order` from an allow-list, `page`/`perPage`, and a
         * `total` beside the rows. "Urgency" is the default and keeps the
         * old rule — lapsed paperwork first at the root, alphabetical
         * inside a folder or a search, because those are different visits
         * with different questions. A caller that never asks for a page
         * still gets every row, the way it always did.
         */
        type Listed = (typeof withExpiry)[number];
        const compare: Record<string, (a: Listed, b: Listed) => number> = {
          name: (a, b) => a.name.localeCompare(b.name),
          sizeBytes: (a, b) => (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0),
          uploadedAt: (a, b) =>
            new Date(a.uploadedAt).getTime() - new Date(b.uploadedAt).getTime(),
        };
        const sortKey = c.req.query("sort") ?? "urgency";
        const chosen = Object.hasOwn(compare, sortKey)
          ? compare[sortKey]
          : undefined;
        const listed = chosen
          ? [...withExpiry].sort(
              c.req.query("order") === "desc" ? (a, b) => chosen(b, a) : chosen,
            )
          : folderId || query
            ? [...withExpiry].sort((a, b) => a.name.localeCompare(b.name))
            : withExpiry;

        const paged = c.req.query("page") ?? c.req.query("perPage");
        const perPage = Math.min(
          100,
          Math.max(
            1,
            Number.parseInt(c.req.query("perPage") ?? "25", 10) || 25,
          ),
        );
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        return c.json({
          // Named, not merely flagged: "locked" tells somebody they cannot
          // save and leaves them with nobody to ask.
          documents: await withCustomers(
            orgId,
            await withHolders(
              paged
                ? listed.slice((page - 1) * perPage, page * perPage)
                : listed,
              c.get("session").user.id,
            ),
          ),
          total: listed.length,
          folders: query
            ? []
            : tree(folders).length > 0
              ? folders
                  .filter((f) => f.parentId === folderId)
                  .sort((a, b) => a.name.localeCompare(b.name))
              : [],
          breadcrumb: pathTo(folders, folderId),
          expiredCount: withExpiry.filter((d) => d.expiry.state === "expired")
            .length,
          expiringCount: withExpiry.filter((d) => d.expiry.state === "expiring")
            .length,
          // On every listing, so the screen can say the disk is filling
          // while there is still room to act — not when an upload fails.
          disk: await diskState(),
        });
      },
    );

    /**
     * The customers a file can be filed against, for the picker.
     *
     * `contactId` has been on a document since the module was written, and the
     * published documentation says "a document attaches to the customer it
     * belongs to" — while no screen could set it, because there was nothing for
     * a picker to read. The CRM's own list is gated on `crm: read`, which
     * somebody whose job is the filing cabinet has no reason to hold.
     *
     * Names only. The rest of a contact is the CRM's business.
     *
     * Searchable, because five hundred alphabetically is not a list a business
     * with ten thousand contacts can find anybody in — the first five hundred
     * names all begin with A, and the customer being filed for does not.
     */
    ctx.app.get(
      "/api/documents/contacts",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const query = (c.req.query("q") ?? "").trim();
        const rows = await db
          .select({ id: schema.contacts.id, name: schema.contacts.name })
          .from(schema.contacts)
          .where(
            query
              ? and(
                  eq(schema.contacts.organizationId, orgId),
                  ilike(schema.contacts.name, likeContains(query)),
                )
              : eq(schema.contacts.organizationId, orgId),
          )
          .orderBy(asc(schema.contacts.name))
          .limit(500);
        return c.json({ contacts: rows, more: rows.length === 500 });
      },
    );

    // --- the activity log -----------------------------------------------------

    /**
     * Who did what to which file, and when.
     *
     * An audit feed, so its filters are an action and a date range rather
     * than a search box — "who downloaded the payroll file last Tuesday" is
     * the question that brings somebody here, and it narrows by file, by
     * person, by action and by day. Newest first, always: this screen is
     * opened about something that just happened.
     */
    ctx.app.get(
      "/api/documents/activity",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));

        const action = (c.req.query("action") ?? "").trim();
        const actorId = (c.req.query("actorId") ?? "").trim();
        const documentId = (c.req.query("documentId") ?? "").trim();
        const from = dayParam(c.req.query("from"));
        const to = c.req.query("to");

        const perPage = Math.min(
          200,
          Math.max(
            1,
            Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50,
          ),
        );
        const page = Math.max(
          1,
          Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
        );

        const where = and(
          eq(documentEvents.organizationId, orgId),
          ...(action ? [eq(documentEvents.action, action)] : []),
          ...(actorId ? [eq(documentEvents.actorId, actorId)] : []),
          ...(documentId && UUID.test(documentId)
            ? [eq(documentEvents.documentId, documentId)]
            : []),
          ...(from ? [gte(documentEvents.at, from)] : []),
          // The whole of the day named, not midnight at its start.
          ...(to ? [sql`${documentEvents.at} < ${at(dayAfter(to))}`] : []),
        );

        const [rows, [counted]] = await Promise.all([
          db
            .select()
            .from(documentEvents)
            .where(where)
            .orderBy(desc(documentEvents.at), desc(documentEvents.id))
            .limit(perPage)
            .offset((page - 1) * perPage),
          db
            .select({ total: sql<number>`count(*)::int` })
            .from(documentEvents)
            .where(where),
        ]);

        return c.json({
          activity: rows,
          total: counted?.total ?? 0,
          page,
          perPage,
        });
      },
    );

    // --- the trash ------------------------------------------------------------

    /**
     * What has been deleted, who deleted it, and what can still come back.
     *
     * Every delete in this module has written `deletedBy` since the column
     * existed, and nothing ever read it: the screen listed the file, the size
     * and the day, and the question a shared store actually asks — who put
     * this in the trash — was answered by the one column the trash screen did
     * not show. A name rather than the id, through the same `namesFor` this
     * module already uses for lock holders; a person no longer in the user
     * table reads as nobody rather than as a UUID.
     */
    ctx.app.get(
      "/api/documents/trash",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, orgId),
              isNotNull(documents.deletedAt),
            ),
          )
          .orderBy(desc(documents.deletedAt));
        const names = await namesFor(rows.map((d) => d.deletedBy));
        return c.json({
          trash: rows.map((d) => ({
            id: d.id,
            name: d.name,
            category: d.category,
            sizeBytes: d.sizeBytes,
            mimeType: d.mimeType,
            deletedAt: d.deletedAt,
            deletedByName: d.deletedBy
              ? (names.get(d.deletedBy) ?? null)
              : null,
          })),
        });
      },
    );

    /**
     * Empty the trash: purge everything in it, for good.
     *
     * `documents:delete`, like the deletion it finishes. Never refused by the
     * disk guard — this is the biggest single way a business near the limit
     * deletes its way out.
     */
    ctx.app.delete(
      "/api/documents/trash",
      requireSession(),
      requirePermission({ documents: ["delete"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, orgId),
              isNotNull(documents.deletedAt),
            ),
          );
        const actor = actorOf(c.get("session"));
        for (const doc of rows) {
          await purgeDocument(doc);
          await recordActivity({
            organizationId: orgId,
            action: "purged",
            document: { id: doc.id, name: doc.name },
            actor,
          });
        }
        return c.json({ ok: true, purged: rows.length });
      },
    );

    /**
     * Back out of the trash, exactly as it was — its share links included,
     * which were silent while it was binned and answer again now.
     *
     * `documents:delete`, not `update`: restoring is the undo half of
     * deleting, and whoever is trusted with one end of that door is trusted
     * with the other.
     */
    ctx.app.post(
      "/api/documents/:id/restore",
      requireSession(),
      requirePermission({ documents: ["delete"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const doc = await trashedIn(orgId, idFrom(c));
        if (!doc) return c.json({ error: "not found" }, 404);

        const [restored] = await db
          .update(documents)
          .set({ deletedAt: null, deletedBy: null })
          .where(eq(documents.id, doc.id))
          .returning();

        await recordActivity({
          organizationId: orgId,
          action: "restored",
          document: { id: doc.id, name: doc.name },
          actor: actorOf(c.get("session")),
        });

        return c.json({ document: restored });
      },
    );

    /** Out of the trash the other way: the bytes, the versions, the row. */
    ctx.app.delete(
      "/api/documents/:id/purge",
      requireSession(),
      requirePermission({ documents: ["delete"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        // Only from the trash: purging a live document in one step would
        // make the trash a screen rather than a promise.
        const doc = await trashedIn(orgId, idFrom(c));
        if (!doc) return c.json({ error: "not found" }, 404);

        await purgeDocument(doc);
        await recordActivity({
          organizationId: orgId,
          action: "purged",
          document: { id: doc.id, name: doc.name },
          actor: actorOf(c.get("session")),
        });

        return c.json({ ok: true });
      },
    );

    // --- version history ------------------------------------------------------

    /** What a file used to say, newest first. */
    ctx.app.get(
      "/api/documents/:id/versions",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);

        const rows = await db
          .select()
          .from(documentVersions)
          .where(
            and(
              eq(documentVersions.organizationId, orgId),
              eq(documentVersions.documentId, document.id),
            ),
          )
          .orderBy(desc(documentVersions.replacedAt));

        return c.json({
          versions: rows.map((v) => ({
            id: v.id,
            sizeBytes: v.sizeBytes,
            replacedBy: v.replacedBy,
            replacedByName: v.replacedByName,
            replacedAt: v.replacedAt,
          })),
        });
      },
    );

    /**
     * Make an old version current again.
     *
     * A swap, not a copy: today's key becomes a version row, the version's
     * key becomes current, and the restored row goes because its bytes now
     * belong to the document. No bytes move, nothing new is written, so the
     * disk guard has no business here — restoring is free even at the limit.
     */
    ctx.app.post(
      "/api/documents/:id/versions/:versionId/restore",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        const holder = await heldByAnother(document, c.get("session"));
        if (holder) return c.json({ error: lockedMessage(holder) }, 423);

        const versionId = idFrom(c, "versionId");
        const [version] = versionId
          ? await db
              .select()
              .from(documentVersions)
              .where(
                and(
                  eq(documentVersions.id, versionId),
                  eq(documentVersions.documentId, document.id),
                  eq(documentVersions.organizationId, orgId),
                ),
              )
              .limit(1)
          : [];
        if (!version) return c.json({ error: "not found" }, 404);

        const actor = actorOf(c.get("session"));
        // Today's bytes become the history they are about to be.
        await db.insert(documentVersions).values({
          organizationId: orgId,
          documentId: document.id,
          fileKey: document.fileKey,
          sizeBytes: document.sizeBytes,
          replacedBy: actor.id,
          replacedByName: actor.name,
        });
        const [restored] = await db
          .update(documents)
          .set({
            fileKey: version.fileKey,
            sizeBytes: version.sizeBytes,
            updatedAt: new Date(),
          })
          .where(eq(documents.id, document.id))
          .returning();
        await db
          .delete(documentVersions)
          .where(eq(documentVersions.id, version.id));

        await recordActivity({
          organizationId: orgId,
          action: "version.restored",
          document: { id: document.id, name: document.name },
          actor,
        });

        return c.json({ document: restored });
      },
    );

    /**
     * Take the file, so nobody saves over you.
     *
     * A conditional update rather than a read and then a write: two people
     * clicking Lock in the same second must not both come away believing
     * they hold it, and the only place that can be decided is the row.
     *
     * Locking one you already hold is not an error. It is what the screen
     * does when somebody opens the same file in a second tab, and refusing
     * it would mean a person could lock themselves out of their own work.
     */
    ctx.app.post(
      "/api/documents/:id/lock",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = idFrom(c);
        if (!id) return c.json({ error: "not found" }, 404);
        const session = c.get("session");

        const [taken] = await db
          .update(documents)
          .set({ lockedBy: session.user.id })
          .where(
            and(
              eq(documents.id, id),
              eq(documents.organizationId, orgId),
              isNull(documents.deletedAt),
              or(
                isNull(documents.lockedBy),
                eq(documents.lockedBy, session.user.id),
              ),
            ),
          )
          .returning();
        if (taken) {
          const [held] = await withHolders([taken], session.user.id);
          return c.json({ document: held });
        }

        // Either it is not this business's file, or somebody else has it.
        // The two are told apart here rather than in the update, so a file
        // from another organization stays a 404.
        const document = await documentIn(orgId, id);
        if (!document) return c.json({ error: "not found" }, 404);
        const holder = await heldByAnother(document, session);
        return c.json({ error: lockedMessage(holder ?? "somebody else") }, 423);
      },
    );

    /**
     * Give it back — or, for an administrator, take it back.
     *
     * A lock nobody can lift is a file nobody can touch for as long as its
     * holder is on leave, which is a worse failure than the one locking
     * exists to prevent. `settings:update` is the grant that marks whoever
     * administers this business; holding every Documents permission there is
     * is deliberately not enough.
     *
     * Releasing a lock nobody holds answers yes rather than complaining: the
     * screen's Release button and a colleague's release can race, and the
     * person clicking wanted the file unlocked, which it is.
     */
    ctx.app.delete(
      "/api/documents/:id/lock",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const session = c.get("session");
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        if (!document.lockedBy) {
          return c.json({
            document: { ...document, lockedByName: null, lockedByMe: false },
          });
        }

        if (
          document.lockedBy !== session.user.id &&
          !(await mayAccess(c.req.raw.headers, { settings: ["update"] }))
        ) {
          const holder = await heldByAnother(document, session);
          return c.json(
            {
              error: `${holder ?? "somebody else"} has this file open. Only they or an administrator can release it.`,
            },
            403,
          );
        }

        const [freed] = await db
          .update(documents)
          .set({ lockedBy: null })
          .where(
            and(
              eq(documents.id, document.id),
              eq(documents.organizationId, orgId),
            ),
          )
          .returning();
        return c.json({
          document: { ...freed, lockedByName: null, lockedByMe: false },
        });
      },
    );

    // --- upload, download, preview -------------------------------------------

    /**
     * Upload.
     *
     * Multipart rather than a signed URL to object storage: this runs on the
     * customer's own machine, and a self-hosted instance with no cloud account
     * must still be able to keep its files.
     */
    ctx.app.post(
      "/api/documents",
      requireSession(),
      requirePermission({ documents: ["create"] }),
      moduleOnly,
      // Counted off the stream, at the store's own per-file limit: `file.size`
      // below exists only once the whole body is already in memory.
      uploadBodyLimit(MAX_BYTES),
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);

        /*
         * The disk answers before the request body is read: a refusal that
         * arrives after 100MB crossed the wire saved nothing. Deleting,
         * downloading and sharing are deliberately not behind this — a
         * full disk is fixed by deleting things, and a guard across the
         * way out would be worse than no guard.
         */
        const disk = await diskState();
        if (disk?.state === "full") {
          return c.json({ error: diskFullMessage(disk) }, 507);
        }

        const form = await c.req.formData().catch(() => null);
        const file = form?.get("file");
        if (!(file instanceof File) || file.size === 0) {
          return c.json({ error: "a file is required" }, 400);
        }
        if (file.size > MAX_BYTES) {
          return c.json(
            { error: `that file is larger than ${MAX_BYTES / 1024 / 1024}MB` },
            413,
          );
        }

        // Foreign bytes, so the same check the drop-off point makes.
        const unsafe = await scanRefusal([file]);
        if (unsafe) {
          const refusal = scanRefusalJson(unsafe);
          return c.json(refusal.body, refusal.status);
        }

        // Each form field text or a 400 naming it: a file sent where a word
        // belongs was stored as the words "[object File]".
        const category =
          asTextOrNothing(form?.get("category"), "category") ?? "other";
        if (!isCategory(category)) {
          return c.json({ error: "that is not a category" }, 400);
        }

        const expiresRaw = (
          asTextOrNothing(form?.get("expiresOn"), "expiresOn") ?? ""
        ).trim();
        const expiresOn = expiresRaw ? dayFrom(expiresRaw) : null;
        if (expiresRaw && !expiresOn) {
          return c.json({ error: "that is not a date" }, 400);
        }

        const folderId = await folderFrom(orgId, form?.get("folderId"));
        if (folderId === undefined) {
          return c.json({ error: "no such folder" }, 400);
        }

        const contactId =
          asTextOrNothing(form?.get("contactId"), "contactId")?.trim() || null;
        const named = (asTextOrNothing(form?.get("name"), "name") ?? "")
          .trim()
          .slice(0, MOST_NAME);
        const notes =
          asTextOrNothing(form?.get("notes"), "notes")?.trim() || null;
        if (contactId) {
          // A uuid column answers a malformed value with an error rather than an
          // empty row, so this would be a 500 instead of "no such contact".
          if (!isUuid(contactId)) {
            return c.json({ error: "no such contact" }, 400);
          }
          const [contact] = await db
            .select({ id: schema.contacts.id })
            .from(schema.contacts)
            .where(
              and(
                eq(schema.contacts.id, contactId),
                eq(schema.contacts.organizationId, orgId),
              ),
            )
            .limit(1);
          if (!contact) return c.json({ error: "no such contact" }, 400);
        }

        const key = await store(orgId, file.name, file);
        const [document] = await withStoredBytes(key, () =>
          db
            .insert(documents)
            .values({
              organizationId: orgId,
              name: named || file.name.slice(0, MOST_NAME),
              fileKey: key,
              mimeType: file.type || null,
              sizeBytes: file.size,
              category,
              expiresOn,
              contactId,
              folderId,
              uploadedBy: session.user.id,
              notes,
            })
            .returning(),
        );

        if (document) {
          await recordActivity({
            organizationId: orgId,
            action: "uploaded",
            document: { id: document.id, name: document.name },
            actor: actorOf(session),
          });
        }

        return c.json(
          {
            document,
            expiry: expiryOf(expiresOn, {
              now: dayIn(new Date(), await timezoneFor(orgId)),
            }),
          },
          201,
        );
      },
    );

    /**
     * Download.
     *
     * Always an attachment, whatever the file claims to be: an uploaded file is
     * a stranger's document, and one rendered in this origin could run a script
     * against a signed-in session. Preview is a separate route that says no to
     * exactly the types that can.
     */
    ctx.app.get(
      "/api/documents/:id/file",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        // Downloads are logged, previews are not: an investigation asks who
        // took the file away, and a folder of photographs fires one preview
        // per thumbnail on every visit — noise that would bury the answer.
        await recordActivity({
          organizationId: orgId,
          action: "downloaded",
          document: { id: document.id, name: document.name },
          actor: actorOf(session),
        });
        return serve(document, "attachment");
      },
    );

    /**
     * An expiry somebody picked off a calendar lasts the whole of that day.
     *
     * Both screens offer a `type="date"` control, so what arrives is a bare day —
     * and `new Date("2026-10-10")` is midnight UTC. Compared with `now`, as both
     * lookups do, the link was dead for the entire day the person chose, and from the
     * evening before for a business west of Greenwich. Picking today produced a link
     * that had already expired.
     *
     * The column is an instant and stays one, which is why its name ends in `At`:
     * `dates-are-days.test.ts` scans for names ending `Date`, `On`, `Until` or `Day`,
     * so a day arriving into an `At` field is a shape that sweep cannot see. The fix
     * belongs here, at the write, where the day becomes the instant it means — the
     * midnight *after* it.
     *
     * An explicit branch rather than passing everything through `dayAfter`, because
     * `dayFrom` reads the day out of a full timestamp too: a caller who sends
     * `2026-10-10T09:00:00Z` means nine in the morning and should keep it.
     */
    const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

    function expiryFrom(raw: string): Date {
      const value = raw.trim();
      /*
       * The day itself, at midnight UTC, which is how this product stores a day.
       *
       * The first fix for this stored `dayAfter` — the midnight following — so an
       * instant comparison would let the chosen day through. That worked, and left
       * the last hours of that day missing west of Greenwich, and it made this the
       * one place answering the question differently from the shop's sale window,
       * the links module's test window and scheduling's private links. The verdict
       * compares days in the organization's timezone now, like all three, so what
       * belongs here is the day.
       */
      return DAY_ONLY.test(value) ? demandDay(value) : demandDate(value);
    }

    /** The same bytes, shown in place, for the types that are safe to render. */
    ctx.app.get(
      "/api/documents/:id/preview",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        if (!previewable(document.mimeType)) {
          return c.json({ error: "that cannot be shown here" }, 415);
        }
        return serve(document, "inline");
      },
    );

    /** A text file's contents, for editing in place. */
    ctx.app.get(
      "/api/documents/:id/text",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        if (!isText(document.mimeType)) {
          return c.json({ error: "that is not a text file" }, 415);
        }
        if ((document.sizeBytes ?? 0) > MAX_EDITABLE_BYTES) {
          return c.json({ error: "that file is too big to edit here" }, 413);
        }

        const path = pathFor(document.fileKey);
        const file = path ? Bun.file(path) : null;
        if (!file || !(await file.exists())) {
          return c.json(
            { error: "the file is missing from this instance" },
            410,
          );
        }
        return c.json({ text: await file.text() });
      },
    );

    /**
     * Saving an edit writes new bytes under a new key.
     *
     * Writing over the old file would leave anyone mid-download with half of
     * one version and half of another, and a share link pointing at bytes that
     * changed under it. The old key is removed only once the row has moved on.
     */
    ctx.app.put(
      "/api/documents/:id/text",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        if (!isText(document.mimeType)) {
          return c.json({ error: "that is not a text file" }, 415);
        }
        const holder = await heldByAnother(document, c.get("session"));
        if (holder) return c.json({ error: lockedMessage(holder) }, 423);

        const body = (await c.req.json().catch(() => ({}))) as {
          text?: unknown;
        };
        if (typeof body.text !== "string") {
          return c.json({ error: "Write something first." }, 400);
        }
        const bytes = new TextEncoder().encode(body.text).length;
        if (bytes > MAX_EDITABLE_BYTES) {
          return c.json({ error: "that is too big to save here" }, 413);
        }

        /*
         * An edit writes new bytes and now keeps the old ones as a version,
         * so on a full disk it is refused the same way an upload is. The
         * ways out of a full disk — delete, restore, purge — write nothing
         * and are never behind this guard.
         */
        const disk = await diskState();
        if (disk?.state === "full") {
          return c.json({ error: diskFullMessage(disk) }, 507);
        }

        const session = c.get("session");
        const key = await store(orgId, document.name, body.text);
        const [updated] = await withStoredBytes(key, () =>
          db
            .update(documents)
            .set({ fileKey: key, sizeBytes: bytes, updatedAt: new Date() })
            .where(eq(documents.id, document.id))
            .returning(),
        );

        /*
         * The old bytes used to be deleted here. They are the version now:
         * the edit already wrote its new content under a fresh key, so
         * history costs one row and no copying. `retention.ts` bounds how
         * many are kept and for how long.
         */
        const actor = actorOf(session);
        await db.insert(documentVersions).values({
          organizationId: orgId,
          documentId: document.id,
          fileKey: document.fileKey,
          sizeBytes: document.sizeBytes,
          replacedBy: actor.id,
          replacedByName: actor.name,
        });

        await recordActivity({
          organizationId: orgId,
          action: "edited",
          document: { id: document.id, name: document.name },
          actor,
        });

        return c.json({ document: updated });
      },
    );

    /**
     * A new version of a file that is not text.
     *
     * Versioning was real and reachable by exactly one path: the text editor.
     * Save a note twice and the first save was kept; replace a contract, a
     * scan or a spreadsheet and there was no way to do it at all — the only
     * upload route creates a document, so "the new one" arrived as a second
     * file beside the old one with the same name. A store that keeps the
     * history of a note and not of a signed PDF has it exactly backwards.
     *
     * Same bytes-for-a-key swap the editor does, so history costs one row
     * and no copying, and the same three refusals: somebody else's lock, a
     * full disk, and a file past the size this store takes.
     *
     * Found 2026-09-28.
     */
    ctx.app.post(
      "/api/documents/:id/content",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      uploadBodyLimit(MAX_BYTES),
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);
        const holder = await heldByAnother(document, session);
        if (holder) return c.json({ error: lockedMessage(holder) }, 423);

        // Before the body is read, for the reason the upload route gives: a
        // refusal that arrives after 100MB crossed the wire saved nothing.
        const disk = await diskState();
        if (disk?.state === "full") {
          return c.json({ error: diskFullMessage(disk) }, 507);
        }

        const form = await c.req.formData().catch(() => null);
        const file = form?.get("file");
        if (!(file instanceof File) || file.size === 0) {
          return c.json({ error: "a file is required" }, 400);
        }
        if (file.size > MAX_BYTES) {
          return c.json(
            { error: `that file is larger than ${MAX_BYTES / 1024 / 1024}MB` },
            413,
          );
        }

        // Foreign bytes again, and the more dangerous of the two doors: this
        // one replaces something people have already filed, shared and linked
        // to, so a bad file arrives wearing a name they trust.
        const unsafeReplacement = await scanRefusal([file]);
        if (unsafeReplacement) {
          const refusal = scanRefusalJson(unsafeReplacement);
          return c.json(refusal.body, refusal.status);
        }

        /*
         * The name stays. What is being replaced is the contents of a file
         * somebody has already filed, shared and linked to — renaming it
         * because the new upload came off a different machine would break
         * every one of those for a reason nobody asked for. Renaming is its
         * own action, on its own control.
         */
        const key = await store(orgId, document.name, file);
        const [updated] = await withStoredBytes(key, () =>
          db
            .update(documents)
            .set({
              fileKey: key,
              sizeBytes: file.size,
              mimeType: file.type || document.mimeType,
              updatedAt: new Date(),
            })
            .where(eq(documents.id, document.id))
            .returning(),
        );

        const actor = actorOf(session);
        await db.insert(documentVersions).values({
          organizationId: orgId,
          documentId: document.id,
          fileKey: document.fileKey,
          sizeBytes: document.sizeBytes,
          replacedBy: actor.id,
          replacedByName: actor.name,
        });

        await recordActivity({
          organizationId: orgId,
          action: "edited",
          document: { id: document.id, name: document.name },
          actor,
        });

        return c.json({ document: updated });
      },
    );

    /** A folder, or the whole store, as one archive. */
    ctx.app.get(
      "/api/documents/archive",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const folders = await foldersOf(orgId);
        const from = c.req.query("folderId") ?? null;
        if (from && !folders.some((f) => f.id === from)) {
          return c.json({ error: "no such folder" }, 404);
        }

        const within = from ? descendants(folders, from) : null;
        const rows = await db
          .select()
          .from(documents)
          .where(
            within
              ? and(
                  eq(documents.organizationId, orgId),
                  isNull(documents.deletedAt),
                  inArray(documents.folderId, within),
                )
              : and(
                  eq(documents.organizationId, orgId),
                  isNull(documents.deletedAt),
                ),
          )
          .orderBy(asc(documents.name));

        const names = uniqueNames(
          rows.map((r) => archivePath(folders, r.folderId, from, r.name)),
        );
        const entries: { name: string; data: Blob; modified: Date }[] = [];
        let total = 0;
        for (const [i, row] of rows.entries()) {
          const path = pathFor(row.fileKey);
          const file = path ? Bun.file(path) : null;
          // A row whose bytes have gone is skipped rather than fatal: one
          // missing file must not cost somebody the other thirty.
          if (!file || !(await file.exists())) continue;
          total += file.size;
          entries.push({
            name: names[i] as string,
            data: file,
            modified: row.updatedAt,
          });
        }

        // Refused before the first byte, with the reason, rather than tying
        // the instance up on an archive nobody should pull through a browser.
        const most = maxArchiveBytes();
        if (total > most) {
          return c.json(
            {
              error: `those files add up to more than the ${Math.max(1, Math.round(most / 1024 / 1024))} MB an archive may hold — download a smaller folder, or back up the files directory itself`,
            },
            413,
          );
        }

        /*
         * And a count, because the byte cap does not bound this one.
         *
         * A zip's central directory holds its entry count in sixteen bits, and
         * `zip.ts` writes it with `setUint16` — so past 65,535 files the number
         * wraps and the archive is quietly malformed, downloaded with a 200 and
         * unreadable at the other end. The byte cap covers file contents only, and
         * an archive of very many very small files reaches this long before it
         * reaches two gigabytes.
         *
         * Refused with the same shape as the size cap: before the first byte,
         * saying why, rather than handing somebody a corrupt download.
         */
        const MOST_ENTRIES = 65_535;
        if (entries.length > MOST_ENTRIES) {
          return c.json(
            {
              error: `that is ${entries.length} files, and an archive may hold ${MOST_ENTRIES} — download a smaller folder, or back up the files directory itself`,
            },
            413,
          );
        }

        const label = from
          ? (folders.find((f) => f.id === from)?.name ?? "documents")
          : "documents";
        return new Response(zipStream(entries) as unknown as BodyInit, {
          headers: {
            "content-type": "application/zip",
            "content-disposition": contentDisposition(
              "attachment",
              `${label}.zip`,
            ),
          },
        });
      },
    );

    // --- one document ---------------------------------------------------------

    ctx.app.patch(
      "/api/documents/:id",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = idFrom(c);
        if (!id) return c.json({ error: "not found" }, 404);
        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;

        const patch: Record<string, unknown> = {};
        if (body.name !== undefined) {
          const name = asText(body.name, "name").trim().slice(0, MOST_NAME);
          if (!name) return c.json({ error: "a name is required" }, 400);
          patch.name = name;
        }
        if (body.category !== undefined) {
          if (!isCategory(body.category)) {
            return c.json({ error: "that is not a category" }, 400);
          }
          patch.category = body.category;
        }
        if (body.expiresOn !== undefined) {
          if (body.expiresOn === null || body.expiresOn === "") {
            patch.expiresOn = null;
          } else {
            // A day, as the column holds it — and a real one: 30 February
            // used to roll into March and expire a certificate two days late.
            const d = dayFrom(body.expiresOn);
            if (!d) {
              return c.json({ error: "that is not a date" }, 400);
            }
            patch.expiresOn = d;
          }
        }
        if (body.notes !== undefined) {
          patch.notes = asText(body.notes, "notes").trim() || null;
        }
        /*
         * Which customer this belongs to, changeable after the fact.
         *
         * Most filing happens later — a contract is uploaded on the day it is
         * signed and matched to the customer when somebody goes looking for it —
         * so accepting it only at upload would have left the same column
         * unreachable for every file already in the cabinet.
         */
        if (body.contactId !== undefined) {
          if (body.contactId === null || body.contactId === "") {
            patch.contactId = null;
          } else if (!isUuid(asText(body.contactId, "contactId"))) {
            return c.json({ error: "no such contact" }, 400);
          } else {
            const [contact] = await db
              .select({ id: schema.contacts.id })
              .from(schema.contacts)
              .where(
                and(
                  eq(schema.contacts.id, asText(body.contactId, "contactId")),
                  eq(schema.contacts.organizationId, orgId),
                ),
              )
              .limit(1);
            if (!contact) return c.json({ error: "no such contact" }, 400);
            patch.contactId = contact.id;
          }
        }
        if (body.folderId !== undefined) {
          const folderId = await folderFrom(orgId, body.folderId);
          if (folderId === undefined) {
            return c.json({ error: "no such folder" }, 400);
          }
          patch.folderId = folderId;
        }
        if (Object.keys(patch).length === 0) {
          return c.json({ error: "nothing to change" }, 400);
        }
        patch.updatedAt = new Date();

        // What it was called and where it sat, so the log can say what
        // changed rather than only that something did.
        const before = await documentIn(orgId, id);
        if (!before) return c.json({ error: "not found" }, 404);

        const [document] = await db
          .update(documents)
          .set(patch)
          .where(and(eq(documents.id, id), eq(documents.organizationId, orgId)))
          .returning();
        if (!document) return c.json({ error: "not found" }, 404);

        const actor = actorOf(c.get("session"));
        if (patch.name !== undefined && patch.name !== before.name) {
          await recordActivity({
            organizationId: orgId,
            action: "renamed",
            document: { id: document.id, name: before.name },
            actor,
            detail: { from: before.name, to: document.name },
          });
        }
        if (
          body.folderId !== undefined &&
          document.folderId !== before.folderId
        ) {
          const rows = await foldersOf(orgId);
          await recordActivity({
            organizationId: orgId,
            action: "moved",
            document: { id: document.id, name: document.name },
            actor,
            detail: {
              from: folderLabel(rows, before.folderId),
              to: folderLabel(rows, document.folderId),
            },
          });
        }

        return c.json({
          document,
          expiry: expiryOf(document.expiresOn, {
            now: dayIn(new Date(), await timezoneFor(orgId)),
          }),
        });
      },
    );

    /**
     * A second copy, with its own bytes.
     *
     * Copying the row and pointing both at one key would mean editing or
     * deleting either one changes the other — which is not what anybody means
     * by a copy.
     */
    ctx.app.post(
      "/api/documents/:id/copy",
      requireSession(),
      requirePermission({ documents: ["create"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);
        const source = await documentIn(orgId, idFrom(c));
        if (!source) return c.json({ error: "not found" }, 404);

        // A copy is new bytes on the same disk, so the upload guard holds.
        const disk = await diskState();
        if (disk?.state === "full") {
          return c.json({ error: diskFullMessage(disk) }, 507);
        }

        const body = (await c.req.json().catch(() => ({}))) as {
          folderId?: unknown;
          name?: unknown;
        };
        const folderId =
          body.folderId === undefined
            ? source.folderId
            : await folderFrom(orgId, body.folderId);
        if (folderId === undefined) {
          return c.json({ error: "no such folder" }, 400);
        }

        const path = pathFor(source.fileKey);
        const file = path ? Bun.file(path) : null;
        if (!file || !(await file.exists())) {
          return c.json(
            { error: "the file is missing from this instance" },
            410,
          );
        }

        const name =
          asText(body.name, "name").trim() || `${source.name} (copy)`;
        const key = await store(orgId, name, await file.arrayBuffer());
        const [copy] = await withStoredBytes(key, () =>
          db
            .insert(documents)
            .values({
              organizationId: orgId,
              name,
              fileKey: key,
              mimeType: source.mimeType,
              sizeBytes: source.sizeBytes,
              category: source.category,
              expiresOn: source.expiresOn,
              contactId: source.contactId,
              folderId,
              uploadedBy: session.user.id,
              notes: source.notes,
            })
            .returning(),
        );

        if (copy) {
          await recordActivity({
            organizationId: orgId,
            action: "copied",
            document: { id: copy.id, name: copy.name },
            actor: actorOf(session),
            detail: { fromId: source.id, fromName: source.name },
          });
        }

        return c.json({ document: copy }, 201);
      },
    );

    ctx.app.delete(
      "/api/documents/:id",
      requireSession(),
      requirePermission({ documents: ["delete"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const id = idFrom(c);
        if (!id) return c.json({ error: "not found" }, 404);

        const session = c.get("session");
        const open = await documentIn(orgId, id);
        if (!open) return c.json({ error: "not found" }, 404);
        const holder = await heldByAnother(open, session);
        if (holder) return c.json({ error: lockedMessage(holder) }, 423);

        // Into the trash, not off the disk: a deletion is one click, and the
        // trash is what makes that click survivable. The bytes are freed by
        // an explicit purge or by the trash window running out — never here.
        //
        // The lock goes with it. Only its holder could have got this far, and
        // a file that comes back out of the trash still locked to somebody
        // who has long forgotten about it is a support call.
        const [gone] = await db
          .update(documents)
          .set({
            deletedAt: new Date(),
            deletedBy: session.user.id,
            lockedBy: null,
          })
          .where(
            and(
              eq(documents.id, id),
              eq(documents.organizationId, orgId),
              isNull(documents.deletedAt),
            ),
          )
          .returning();
        if (!gone) return c.json({ error: "not found" }, 404);

        await recordActivity({
          organizationId: orgId,
          action: "deleted",
          document: { id: gone.id, name: gone.name },
          actor: actorOf(session),
        });

        // Its links stop answering now — `sharedDocument` refuses a binned
        // file at the door, with the same not-found a revoked link gets — and
        // are kept, so a restore brings back the link the person already
        // sent. They go for good at purge.

        return c.json({ ok: true });
      },
    );

    // --- sharing --------------------------------------------------------------

    ctx.app.get(
      "/api/documents/:id/shares",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);

        const rows = await db
          .select()
          .from(documentShares)
          .where(eq(documentShares.documentId, document.id));

        // No `url` here: only the token's hash is kept, so the link cannot be
        // reconstructed later. It is shown once, when the share is created.
        return c.json({
          shares: rows.map((s) => ({
            id: s.id,
            hasPassword: s.passwordHash !== null,
            expiresAt: s.expiresAt,
            mode: s.mode,
            maxDownloads: s.maxDownloads,
            downloadCount: s.downloadCount,
            createdAt: s.createdAt,
          })),
        });
      },
    );

    ctx.app.post(
      "/api/documents/:id/shares",
      requireSession(),
      // Creating one is an update to the document's reach, not a new document,
      // and it is deliberately not something a read-only role can do.
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);
        const document = await documentIn(orgId, idFrom(c));
        if (!document) return c.json({ error: "not found" }, 404);

        const body = (await c.req.json().catch(() => ({}))) as {
          password?: unknown;
          expiresAt?: unknown;
          mode?: unknown;
          maxDownloads?: unknown;
        };

        let expiresAt: Date | null = null;
        if (body.expiresAt) {
          expiresAt = expiryFrom(asText(body.expiresAt, "expiresAt"));
          if (Number.isNaN(expiresAt.getTime())) {
            return c.json({ error: "that is not a date" }, 400);
          }
        }

        const mode = body.mode === undefined ? "download" : body.mode;
        if (mode !== "download" && mode !== "view") {
          return c.json({ error: "a link downloads, or it only views" }, 400);
        }
        // A view-only link to a file the browser cannot render would open on
        // nothing — better refused now, to the person who can pick otherwise,
        // than at the door to a stranger who cannot.
        if (mode === "view" && !previewable(document.mimeType)) {
          return c.json(
            {
              error:
                "that file cannot be shown in a browser — a view-only link would show nothing",
            },
            400,
          );
        }

        let maxDownloads: number | null = null;
        if (body.maxDownloads !== undefined && body.maxDownloads !== null) {
          if (
            typeof body.maxDownloads !== "number" ||
            !Number.isInteger(body.maxDownloads) ||
            body.maxDownloads < 1
          ) {
            return c.json(
              {
                error:
                  "the download limit must be a whole number, at least one",
              },
              400,
            );
          }
          maxDownloads = body.maxDownloads;
        }

        const passwordAsked = asTextOrNothing(body.password, "password");
        const password = passwordAsked?.trim() ? passwordAsked : null;

        // The one moment the plaintext token exists: it goes into this
        // response's URL and nowhere else. The database keeps its hash.
        const token = newToken();
        const [share] = await db
          .insert(documentShares)
          .values({
            organizationId: orgId,
            documentId: document.id,
            tokenHash: hashToken(token),
            passwordHash: password ? await hashPassword(password) : null,
            expiresAt,
            mode,
            maxDownloads,
            createdBy: session.user.id,
          })
          .returning();
        if (!share) throw new Error("share insert returned no row");

        await recordActivity({
          organizationId: orgId,
          action: "share.created",
          document: { id: document.id, name: document.name },
          actor: actorOf(session),
          detail: { shareId: share.id },
        });

        return c.json(
          {
            share: {
              id: share.id,
              url: `/documents/shared/${token}`,
              hasPassword: share.passwordHash !== null,
              expiresAt: share.expiresAt,
              mode: share.mode,
              maxDownloads: share.maxDownloads,
            },
          },
          201,
        );
      },
    );

    ctx.app.delete(
      "/api/documents/shares/:id",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const shareId = idFrom(c);
        if (!shareId) return c.json({ error: "not found" }, 404);
        const [gone] = await db
          .delete(documentShares)
          .where(
            and(
              eq(documentShares.id, shareId),
              eq(documentShares.organizationId, orgId),
            ),
          )
          .returning();
        if (!gone) return c.json({ error: "not found" }, 404);

        const shared = await documentIn(orgId, gone.documentId);
        await recordActivity({
          organizationId: orgId,
          action: "share.revoked",
          document: { id: gone.documentId, name: shared?.name ?? "" },
          actor: actorOf(c.get("session")),
          detail: { shareId: gone.id },
        });

        return c.json({ ok: true });
      },
    );

    // --- upload links ---------------------------------------------------------

    /**
     * The share a token names but for deposits: one indexed read, then the
     * constant-time re-check, then the rules an upload link never bends —
     * it has always expired or it never existed, both said as 404, and a
     * link into a folder that has since been deleted is closed rather than
     * quietly filing strangers' uploads somewhere nobody asked for.
     */
    async function uploadLinkByToken(token: string) {
      const [row] = await db
        .select()
        .from(documentUploadLinks)
        .where(eq(documentUploadLinks.tokenHash, hashToken(token)))
        .limit(1);
      if (!rowMatches(row, token) || !row) return undefined;
      /*
       * "Until the 15th" means through the 15th, where the business is.
       *
       * The screen offers a `type="date"` control, so the stored value is a day at
       * midnight UTC; compared with the clock the link died at the first second of
       * the day somebody chose. The default is thirty days from now, a genuine
       * instant, and day arithmetic lets that thirtieth day run in full — which is
       * also what "expires in thirty days" means to the person who was told it.
       *
       * Days against days, in the organization's timezone, the same way the share
       * verdict, the shop's sale window, the links module's test window and
       * scheduling's private links all read a dated window.
       */
      const today = dayIn(new Date(), await timezoneFor(row.organizationId));
      if (dayOf(row.expiresAt).getTime() < today.getTime()) return undefined;
      if (row.folderId) {
        const [folder] = await db
          .select({ id: documentFolders.id })
          .from(documentFolders)
          .where(
            and(
              eq(documentFolders.id, row.folderId),
              eq(documentFolders.organizationId, row.organizationId),
            ),
          )
          .limit(1);
        if (!folder) return undefined;
      }
      return row;
    }

    ctx.app.get(
      "/api/documents/upload-links",
      requireSession(),
      requirePermission({ documents: ["read"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const rows = await db
          .select()
          .from(documentUploadLinks)
          .where(eq(documentUploadLinks.organizationId, orgId))
          .orderBy(desc(documentUploadLinks.createdAt));
        const folders = await foldersOf(orgId);

        // No `url`: only the token's hash is kept, exactly like a share's.
        return c.json({
          uploadLinks: rows.map((l) => ({
            id: l.id,
            label: l.label,
            folderId: l.folderId,
            folderName: folderLabel(folders, l.folderId),
            expiresAt: l.expiresAt,
            maxFiles: l.maxFiles,
            maxTotalBytes: l.maxTotalBytes,
            fileCount: l.fileCount,
            totalBytes: l.totalBytes,
            createdAt: l.createdAt,
          })),
        });
      },
    );

    ctx.app.post(
      "/api/documents/upload-links",
      requireSession(),
      // Like making a share link: a change to the store's reach, and
      // deliberately not something a read-only role can do.
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const session = c.get("session");
        const orgId = activeOrganizationId(session);
        const body = (await c.req.json().catch(() => ({}))) as {
          label?: unknown;
          folderId?: unknown;
          expiresAt?: unknown;
          maxFiles?: unknown;
          maxTotalBytes?: unknown;
        };

        const label = asText(body.label, "label").trim().slice(0, 120);
        if (!label) {
          return c.json(
            { error: "a name is required — it is what the visitor sees" },
            400,
          );
        }

        const folderId = await folderFrom(orgId, body.folderId);
        if (folderId === undefined) {
          return c.json({ error: "no such folder" }, 400);
        }

        // Thirty days unless told otherwise: an upload link that never ends
        // is an open file drop, so it always has an end — chosen or default.
        let expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        if (body.expiresAt) {
          expiresAt = expiryFrom(asText(body.expiresAt, "expiresAt"));
          if (Number.isNaN(expiresAt.getTime())) {
            return c.json({ error: "that is not a date" }, 400);
          }
        }

        const limit = (value: unknown, fallback: number): number | null => {
          if (value === undefined || value === null) return fallback;
          if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < 1
          ) {
            return null;
          }
          return value;
        };
        const maxFiles = limit(body.maxFiles, 100);
        const maxTotalBytes = limit(body.maxTotalBytes, 1024 * 1024 * 1024);
        if (maxFiles === null || maxTotalBytes === null) {
          return c.json(
            { error: "a limit must be a whole number, at least one" },
            400,
          );
        }

        // The one moment the plaintext token exists, exactly like a share's.
        const token = newToken();
        const [link] = await db
          .insert(documentUploadLinks)
          .values({
            organizationId: orgId,
            folderId,
            label,
            tokenHash: hashToken(token),
            expiresAt,
            maxFiles,
            maxTotalBytes,
            createdBy: session.user.id,
          })
          .returning();
        if (!link) throw new Error("upload link insert returned no row");

        await recordActivity({
          organizationId: orgId,
          action: "upload_link.created",
          document: { id: link.id, name: label },
          actor: actorOf(session),
          detail: {
            folder: folderLabel(await foldersOf(orgId), folderId),
            expiresAt: expiresAt.toISOString(),
          },
        });

        return c.json(
          {
            uploadLink: {
              id: link.id,
              url: `/documents/upload/${token}`,
              label: link.label,
              folderId: link.folderId,
              expiresAt: link.expiresAt,
              maxFiles: link.maxFiles,
              maxTotalBytes: link.maxTotalBytes,
            },
          },
          201,
        );
      },
    );

    /** Closing the door. Immediate, and for everyone who holds the link. */
    ctx.app.delete(
      "/api/documents/upload-links/:id",
      requireSession(),
      requirePermission({ documents: ["update"] }),
      moduleOnly,
      async (c: RouteContext) => {
        const orgId = activeOrganizationId(c.get("session"));
        const linkId = idFrom(c);
        if (!linkId) return c.json({ error: "not found" }, 404);
        const [gone] = await db
          .delete(documentUploadLinks)
          .where(
            and(
              eq(documentUploadLinks.id, linkId),
              eq(documentUploadLinks.organizationId, orgId),
            ),
          )
          .returning();
        if (!gone) return c.json({ error: "not found" }, 404);

        await recordActivity({
          organizationId: orgId,
          action: "upload_link.revoked",
          document: { id: gone.id, name: gone.label },
          actor: actorOf(c.get("session")),
          detail: { received: gone.fileCount },
        });

        return c.json({ ok: true });
      },
    );

    /**
     * The page a stranger with an upload link lands on.
     *
     * Gated by entitlement, unlike the share page, and the difference is
     * deliberate: a share link honours something already handed out — a
     * read of one known file — so a billing lapse must not snatch it back.
     * An upload link asks the module to keep doing new work: accepting
     * unauthenticated writes onto the instance's disk. When the licence
     * lapses, the most exposed surface this module has stops existing.
     */
    ctx.app.get(
      "/documents/upload/:token",
      moduleOnly,
      async (c: RouteContext) => {
        const limited = rateLimit(`docupload:page:${clientIp(c)}`, 120, 60_000);
        if (!limited.allowed) {
          return c.text("Too many requests. Try again in a moment.", 429, {
            "retry-after": String(limited.retryAfterSeconds),
          });
        }

        const token = c.req.param("token") ?? "";
        const link = await uploadLinkByToken(token);
        if (!link) return c.notFound();

        /*
         * And a module put away under Modules is shut, not merely hidden.
         *
         * The licence closing this surface was already reasoned about above; a
         * business switching the module off itself is the same act with the same
         * consequence, and until now it only took the screens away. The door a
         * stranger writes through stayed open, onto the disk of a module its owner
         * had just switched off — which is what `putAway` exists to stop, in those
         * words. A share link is untouched: that is a read of one known file,
         * already handed out.
         */
        if (await putAway(link.organizationId, "documents")) {
          return c.notFound();
        }

        return c.html(
          uploadPage({
            token,
            credit: await creditFor(link.organizationId, true),
            label: link.label,
            filesLeft: Math.max(0, link.maxFiles - link.fileCount),
            bytesLeft: Math.max(0, link.maxTotalBytes - link.totalBytes),
          }),
        );
      },
    );

    /**
     * The deposit itself: the one write on this instance that needs no
     * account, which is exactly why everything about it is bounded. The
     * caller and the link are both throttled; the disk answers before the
     * body is read; each file obeys the per-file cap; and the link's own
     * count and byte ceilings are spent in one conditional statement, so a
     * batch that would cross a line is refused whole rather than half-taken.
     *
     * What the visitor can never do from here: read, list or delete. The
     * answer to a successful deposit names what they sent and nothing else.
     */
    ctx.app.post(
      "/documents/upload/:token",
      moduleOnly,
      async (c: RouteContext) => {
        const byCaller = rateLimit(`docupload:post:${clientIp(c)}`, 20, 60_000);
        const byLink = rateLimit(
          `docupload:link:${c.req.param("token") ?? ""}`,
          60,
          60_000,
        );
        if (!byCaller.allowed || !byLink.allowed) {
          const retry = Math.max(
            byCaller.retryAfterSeconds,
            byLink.retryAfterSeconds,
          );
          return c.text("Too many uploads. Try again in a moment.", 429, {
            "retry-after": String(retry),
          });
        }

        // The disk answers before the request body is read, exactly like
        // the signed-in upload route: an upload link must not be a way
        // around the guard that keeps the rest of the platform working.
        const disk = await diskState();
        if (disk?.state === "full") {
          return c.text(
            "This drop-off point has no room at the moment. Try again later, or contact whoever sent you the link.",
            507,
          );
        }

        const token = c.req.param("token") ?? "";
        const link = await uploadLinkByToken(token);
        if (!link) return c.notFound();

        // The same as the page above: a module put away takes no deposits
        // either, or switching it off hides the door and leaves it unlocked.
        if (await putAway(link.organizationId, "documents")) {
          return c.notFound();
        }

        const credit = await creditFor(link.organizationId, true);
        const page = (
          notice: { kind: "ok" | "error"; text: string },
          fresh: { fileCount: number; totalBytes: number },
          status: 200 | 400 | 409,
        ) =>
          c.html(
            uploadPage({
              token,
              credit,
              label: link.label,
              filesLeft: Math.max(0, link.maxFiles - fresh.fileCount),
              bytesLeft: Math.max(0, link.maxTotalBytes - fresh.totalBytes),
              notice,
            }),
            status,
          );

        const form = await c.req.formData().catch(() => null);
        const files = (form?.getAll("file") ?? []).filter(
          (f): f is File => f instanceof File && f.size > 0,
        );
        if (files.length === 0) {
          return page(
            { kind: "error", text: "Choose at least one file to send." },
            link,
            400,
          );
        }
        for (const file of files) {
          if (file.size > MAX_BYTES) {
            return c.html(
              uploadPage({
                token,
                credit,
                label: link.label,
                filesLeft: Math.max(0, link.maxFiles - link.fileCount),
                bytesLeft: Math.max(0, link.maxTotalBytes - link.totalBytes),
                notice: {
                  kind: "error",
                  text: `A file can be at most ${MAX_BYTES / 1024 / 1024}MB.`,
                },
              }),
              413,
            );
          }
        }

        /*
         * The malware scan, on the door that most needs it — and now the same
         * `scanRefusal` the two signed-in doors call, rather than a second
         * copy of the rule living here.
         *
         * Every other upload comes from somebody signed in, holding a
         * permission on the thing they are attaching to. This one is open to
         * anybody with the link, writes to the business's own disk, and is
         * opened later by somebody in that business who has no reason to
         * distrust a file that arrived through their own drop-off point.
         *
         * Before the ceilings are spent, not after: a refused batch must not
         * cost the link its remaining files and bytes.
         *
         * The refusal is shaped here rather than by the helper, because this
         * is the one door that answers in HTML — a stranger gets a page with
         * the message on it, not a JSON error nobody will see.
         */
        const unsafe = await scanRefusal(files);
        if (unsafe) {
          const text =
            unsafe.reason === "oversize"
              ? `Files sent here are checked before they are kept, and a file can be at most ${unsafe.limitMb}MB for that check. Send a smaller one, or ask whoever gave you this link for another way.`
              : unsafe.reason === "unavailable"
                ? // Nothing about why: the visitor is anonymous and the state
                  // of our daemons is not their business.
                  "Files cannot be accepted right now. Try again shortly, or contact whoever sent you the link."
                : `${unsafe.file} did not pass a malware scan and was not kept. If you believe that is wrong, contact whoever sent you the link.`;
          return page({ kind: "error", text }, link, 400);
        }

        /*
         * The ceilings are spent in the same statement that checks them —
         * counted in the database, never read-add-written back — so the
         * limit holds at exactly its number under any number of racing
         * callers, and a batch is taken whole or not at all.
         */
        const added = files.length;
        const bytes = files.reduce((sum, f) => sum + f.size, 0);
        const [spent] = await db
          .update(documentUploadLinks)
          .set({
            fileCount: sql`${documentUploadLinks.fileCount} + ${added}`,
            totalBytes: sql`${documentUploadLinks.totalBytes} + ${bytes}`,
          })
          .where(
            and(
              eq(documentUploadLinks.id, link.id),
              sql`${documentUploadLinks.fileCount} + ${added} <= ${documentUploadLinks.maxFiles}`,
              sql`${documentUploadLinks.totalBytes} + ${bytes} <= ${documentUploadLinks.maxTotalBytes}`,
            ),
          )
          .returning();
        if (!spent) {
          return page(
            {
              kind: "error",
              text: "That is more than this link has room for.",
            },
            link,
            409,
          );
        }

        for (const file of files) {
          const key = await store(link.organizationId, file.name, file);
          const [document] = await db
            .insert(documents)
            .values({
              organizationId: link.organizationId,
              name: file.name.trim().slice(0, MOST_NAME) || "upload",
              fileKey: key,
              mimeType: file.type || null,
              sizeBytes: file.size,
              category: "other",
              folderId: link.folderId,
              // Honestly nobody: the link admitted them, and the activity
              // line below is where their identity — such as it is — lives.
              uploadedBy: null,
            })
            .returning();
          if (document) {
            await recordActivity({
              organizationId: link.organizationId,
              action: "uploaded",
              document: { id: document.id, name: document.name },
              actor: null,
              detail: {
                uploadLinkId: link.id,
                label: link.label,
                ip: clientIp(c),
              },
            });
          }
        }

        return page(
          {
            kind: "ok",
            text: `${added} file${added === 1 ? "" : "s"} received. Thank you.`,
          },
          spent,
          200,
        );
      },
    );

    /**
     * The page somebody outside the business lands on.
     *
     * Registered before the application's catch-all, so a link opens a page
     * about the file rather than a sign-in form for an account they will never
     * have. It is plain HTML for the same reason the storefront is: nothing
     * here should need the application's JavaScript to work.
     */
    ctx.app.get("/documents/shared/:token", async (c: RouteContext) => {
      // Unauthenticated, so somebody has to be allowed to hit it — and nobody
      // gets to enumerate tokens with it. Generous, per caller.
      const limited = rateLimit(`docshare:page:${clientIp(c)}`, 120, 60_000);
      if (!limited.allowed) {
        return c.text("Too many requests. Try again in a moment.", 429, {
          "retry-after": String(limited.retryAfterSeconds),
        });
      }

      const token = c.req.param("token") ?? "";
      const share = await shareByToken(token);
      const verdict = await check(
        share,
        null,
        dayIn(
          new Date(),
          share ? await timezoneFor(share.organizationId) : null,
        ),
      );
      if (!share || (!verdict.ok && verdict.reason !== "password")) {
        return c.notFound();
      }

      const document = await sharedDocument(share);
      if (!document) return c.notFound();

      return c.html(
        sharePage({
          token,
          credit: await creditFor(share.organizationId, true),
          name: document.name,
          sizeBytes: document.sizeBytes,
          needsPassword: !verdict.ok,
          verb: share.mode === "view" ? "View" : "Download",
        }),
      );
    });

    /**
     * The bytes behind a link.
     *
     * POST, because a password cannot travel in a URL — it would sit in the
     * browser's history and in every log between here and the visitor. An
     * unknown token, an expired one and a wrong password are all the same
     * answer to a stranger.
     */
    ctx.app.post("/documents/shared/:token", async (c: RouteContext) => {
      const token = c.req.param("token") ?? "";

      /*
       * Limited before any work is done, by link and by caller. A wrong
       * password costs this server an Argon2id verify — deliberately
       * expensive — so an unthrottled guesser is both a brute-force path
       * against the password and a way to buy our CPU at wholesale. Ten a
       * minute per link keeps retries far slower than the hash is costly;
       * the per-caller bucket stops one source spraying many links.
       */
      const byLink = rateLimit(`docshare:link:${token}`, 10, 60_000);
      const byCaller = rateLimit(`docshare:post:${clientIp(c)}`, 30, 60_000);
      if (!byLink.allowed || !byCaller.allowed) {
        const retry = Math.max(
          byLink.retryAfterSeconds,
          byCaller.retryAfterSeconds,
        );
        return c.text("Too many attempts. Try again in a moment.", 429, {
          "retry-after": String(retry),
        });
      }

      /*
       * The token first, then the body — in that order, on purpose.
       *
       * This read the multipart body before it knew whether the token existed,
       * and the body is a stranger's. Both limiters above look like cover and
       * neither is: the per-link key is the token, which the caller chooses, so a
       * fresh random token is a fresh bucket every time; and the per-caller key
       * comes from a header a caller can set. So an anonymous request could ask
       * this process to buffer a very large body, repeatedly, with no credential
       * of any kind and nothing counting it.
       *
       * The upload route next door already had it this way round — the token is
       * resolved before the body is read — so a deposit flood needs a live link
       * first. This route was the odd one out.
       *
       * Nothing a visitor can see changes: an unknown token, an expired one and a
       * wrong password were already the same answer, and `check` never reached
       * Argon2id for a share that does not exist.
       */
      const share = await shareByToken(token);
      if (!share) return c.notFound();
      // Before the body and before Argon2id: a binned document's link is a
      // revoked link, and a revoked link asks for no password.
      const document = await sharedDocument(share);
      if (!document) return c.notFound();

      const form = await c.req.formData().catch(() => null);
      const password =
        asTextOrNothing(form?.get("password"), "password") || null;
      const verdict = await check(
        share,
        password,
        dayIn(new Date(), await timezoneFor(share.organizationId)),
      );
      if (!verdict.ok) {
        if (verdict.reason === "password") {
          return c.html(
            sharePage({
              token,
              credit: await creditFor(share.organizationId, true),
              name: document.name,
              sizeBytes: document.sizeBytes,
              needsPassword: true,
              wrongPassword: password !== null,
              verb: share.mode === "view" ? "View" : "Download",
            }),
            401,
          );
        }
        return c.notFound();
      }

      /*
       * Counted in the database, not read-add-written back: two simultaneous
       * downloads must both land. The limit rides in the same statement, so
       * "stops after N" is exact — two visitors racing for the last use
       * cannot both take it, and the loser gets what any stranger with a
       * dead link gets.
       */
      const [counted] = await db
        .update(documentShares)
        .set({ downloadCount: sql`${documentShares.downloadCount} + 1` })
        .where(
          and(
            eq(documentShares.id, share.id),
            sql`(${documentShares.maxDownloads} is null
              or ${documentShares.downloadCount} < ${documentShares.maxDownloads})`,
          ),
        )
        .returning();
      if (!counted) return c.notFound();

      /*
       * The line an investigation is usually after: the file left the
       * building through a link, taken by nobody signed in. The actor is
       * honestly nobody; the link that admitted them and the address they
       * came from are the identity they have.
       */
      await recordActivity({
        organizationId: share.organizationId,
        action: "share.downloaded",
        document: { id: document.id, name: document.name },
        actor: null,
        detail: { shareId: share.id, ip: clientIp(c), mode: share.mode },
      });

      /*
       * A view-only link renders in the browser and is never an attachment.
       * Creation refuses view links to types the browser cannot show, so the
       * refusal below is a backstop for a row edited by hand — better a plain
       * sentence than quietly promoting a view into a download.
       */
      if (share.mode === "view") {
        if (!previewable(document.mimeType)) {
          return c.text("This file cannot be shown in the browser.", 409);
        }
        return serve(document, "inline");
      }
      return serve(document, "attachment");
    });
  },
});

/** Sends a stored file back, or explains why it cannot. */
async function serve(
  document: {
    organizationId: string;
    name: string;
    fileKey: string;
    mimeType: string | null;
  },
  disposition: "attachment" | "inline",
): Promise<Response> {
  // A key that names an owner must name this row's. The queries above are all
  // org-filtered already; this is the structural backstop for the day one of
  // them isn't. Keys from before the org went into the path carry no segment
  // and pass.
  const keyOrg = keyOrganization(document.fileKey);
  if (keyOrg !== null && keyOrg !== orgSegment(document.organizationId)) {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  const path = pathFor(document.fileKey);
  const file = path ? Bun.file(path) : null;
  if (!file || !(await file.exists())) {
    // The row outlived its file — worth saying plainly rather than serving an
    // empty download that looks like a corrupt certificate.
    return Response.json(
      { error: "the file is missing from this instance" },
      { status: 410 },
    );
  }

  /*
   * Inline only for what the bytes themselves say is a picture or a PDF, and
   * as that type. Anything else asked for in place goes down as a download —
   * with its declared type only when that is media, so a preview's video and
   * audio elements still play it.
   */
  const shown = shownAs(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
  const declared = (document.mimeType ?? "").split(";")[0]?.trim() ?? "";
  const how = disposition === "inline" && shown ? "inline" : "attachment";
  const type = shown
    ? shown
    : /^(video|audio)\/[\w.+-]+$/i.test(declared)
      ? declared
      : "application/octet-stream";

  return new Response(file, {
    headers: {
      /*
       * Never the uploader's content type as it was declared.
       *
       * `mimeType` is whatever the multipart part declared — on a public upload
       * link, whatever a stranger declared. So the type is the one the bytes
       * name (`shownAs`), or a declared video or audio type, which no browser
       * runs, or nothing in particular. The inline branch used to hand the
       * declared type back on the word of `previewable`, which reads that same
       * declaration.
       */
      "content-type": type,
      "content-disposition": contentDisposition(how, document.name),
      // Whatever the stored type says, the browser must not go looking for a
      // better one: sniffing is how a text file becomes a script.
      "x-content-type-options": "nosniff",
      // Shown in place, but with nothing of its own: no scripts, no requests,
      // no access to the page that framed it.
      "content-security-policy":
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
    },
  });
}
