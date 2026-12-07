import { chmod } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";

/**
 * Bytes on the instance's own disk.
 *
 * Local disk is the honest default for a self-hosted product: the business
 * that installed this owns the machine, and a file store whose files live in
 * somebody else's cloud is not one they can unplug. Object storage is the
 * obvious second home, and everything here goes through one pair of functions
 * so adding it later is a file rather than a search.
 */

/** 100MB. Room for a scan, a photograph, or a short video from a job. */
export const MAX_BYTES = 100 * 1024 * 1024;

/** Text a person can sensibly edit in a browser. Bigger is a download. */
export const MAX_EDITABLE_BYTES = 1024 * 1024;

export function filesRoot(): string {
  return resolve(process.env.SENTRELLO_FILES_DIR ?? "/data/files");
}

/**
 * Where a stored key lives, or null if it points anywhere else.
 *
 * Keys are built here and never taken from a request, but they still pass
 * through a database that people edit, so every read resolves the path first —
 * `resolve` collapses `../`, and anything landing outside the files directory
 * is refused rather than opened.
 */
export function pathFor(key: string): string | null {
  const root = filesRoot();
  const path = resolve(root, `./${key}`);
  if (path !== root && !path.startsWith(root + sep)) return null;
  return path;
}

/**
 * A name safe to put on a disk, derived from one typed on somebody else's.
 *
 * Only the basename survives — an upload called `../../etc/passwd` is a file
 * called `passwd` — and leading dots go, so nothing becomes hidden or relative.
 */
export function safeName(name: string, fallback = "document"): string {
  return (
    basename(name)
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .replace(/^[.-]+/, "")
      .slice(0, 120) || fallback
  );
}

/**
 * A fresh key: `documents/<org>/<random>-<name>`.
 *
 * The organization is in the path on purpose. Every query already carries the
 * org filter, but a filter is one `where` clause away from a mistake; a key
 * that names its owner keeps a wrong query from reaching another
 * organization's bytes, and leaves room for object-store-level rules if the
 * bytes ever move off local disk. Keys written before this
 * (`documents/<random>-<name>`, no org segment) still resolve — they are
 * read wherever the row points, never rewritten.
 */
export function newKey(organizationId: string, name: string): string {
  return `documents/${orgSegment(organizationId)}/${crypto.randomUUID().slice(0, 8)}-${safeName(name)}`;
}

/** The organization id as it appears in a key — path-safe characters only. */
export function orgSegment(organizationId: string): string {
  return organizationId.replace(/[^a-zA-Z0-9_-]/g, "") || "org";
}

/**
 * The organization segment a key carries, or null for a pre-prefix key.
 * `documents/<org>/<file>` has one; the old `documents/<file>` shape does not.
 */
export function keyOrganization(key: string): string | null {
  const parts = key.split("/");
  return parts.length >= 3 && parts[0] === "documents"
    ? (parts[1] ?? null)
    : null;
}

/**
 * The files folder could not be written to.
 *
 * Missing, read-only or owned by somebody else, it used to reach the person
 * uploading as "something went wrong", with the reason only in a stack trace.
 * The message names the configured folder and nothing more, so whoever runs
 * the server knows what to fix; the real error goes to the log.
 */
export class StorageUnavailableError extends Error {
  readonly status = 503;
  constructor(readonly root: string) {
    super(
      `Files can't be saved: the storage folder ${root} is missing or not writable on the server. Whoever runs this server needs to create it or let Sentrello write to it.`,
    );
    this.name = "StorageUnavailableError";
  }
}

/** What the system says when a folder is missing or will not take a file. */
const UNWRITABLE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS"]);

/** Writes bytes under a fresh key and returns it. */
export async function store(
  organizationId: string,
  name: string,
  data: Blob | ArrayBuffer | string,
): Promise<string> {
  const key = newKey(organizationId, name);
  const path = pathFor(key);
  if (!path) throw new Error("refusing to write outside the files directory");
  /*
   * Owner only, like every attachment the SDK writes.
   *
   * `Bun.write` takes the umask, which on an ordinary install leaves a
   * customer's contracts, invoices and identity documents world-readable to
   * anything else running on that machine. A self-hosted instance frequently
   * shares a box with something else — that is most of the point of self-hosting
   * — and `attachments.ts` has written `{ mode: 0o600 }` for exactly this reason
   * since it was written. This was the one file store that did not.
   *
   * Chmod after the write rather than an option on it, because `Bun.write` has
   * no mode argument. The file exists for an instant at the umask's mode; that
   * is a far smaller window than for ever, and the alternative is a second
   * implementation of a streaming write.
   */
  try {
    // Bun.write makes any missing folders on the way, so an error here means
    // the folder could not be made or written: a permissions problem, or a
    // parent that does not exist and cannot be created.
    await Bun.write(path, data as Blob);
    await chmod(path, 0o600);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code !== "string" || !UNWRITABLE.has(code)) throw err;
    console.error(`[documents] could not write ${path}:`, err);
    throw new StorageUnavailableError(filesRoot());
  }
  return key;
}

/**
 * The most a folder download may add up to. Beyond this the request is
 * refused with an explanation rather than tying the instance up for however
 * long the archive takes; anything bigger is a backup, and backups are the
 * operator's `SENTRELLO_FILES_DIR`, not a browser download. Also keeps the
 * archive inside the zip format's 4GiB limit — past that it needs zip64.
 * `SENTRELLO_MAX_ARCHIVE_BYTES` overrides, within that ceiling.
 */
export function maxArchiveBytes(): number {
  const set = Number(process.env.SENTRELLO_MAX_ARCHIVE_BYTES);
  const cap = 4 * 1024 ** 3 - 1;
  if (Number.isFinite(set) && set > 0) return Math.min(set, cap);
  return 2 * 1024 ** 3;
}

/**
 * What a browser may render in our own origin, and what it must download.
 *
 * An uploaded file is a stranger's document. HTML and SVG carry scripts, and a
 * script served from this origin runs against a signed-in session, so those
 * are never inline whatever they claim to be. The rest are shown with
 * `nosniff` and a sandbox, so a mislabelled file cannot promote itself.
 */
/**
 * Markup and script, which a browser runs rather than shows.
 *
 * The paragraph above promised that HTML never goes inline, and only SVG was
 * ever on the list — `isText` begins `type.startsWith("text/")`, so `text/html`
 * walked straight through it, and `application/javascript` and
 * `application/xml` came with it. The declared type is the uploader's: on a
 * public upload link it is whatever a stranger's multipart part says, with
 * nothing sniffing the bytes to disagree.
 *
 * What stopped it being stored cross-site scripting is one header — the
 * `sandbox; default-src 'none'` on every file response — and a promise kept by a
 * single header is a promise one edit away from being broken. It is also not the
 * whole harm: attacker-written HTML rendering under the instance's own hostname
 * is a convincing place to put a sign-in form, sandbox or no sandbox.
 *
 * `isText` is left alone deliberately. It answers a different question — what
 * somebody can reasonably edit in place — and a `.html` file in a document store
 * is perfectly editable. It just is not viewable.
 */
const RUNS_IN_A_BROWSER = new Set([
  "text/html",
  "text/xml",
  "text/xsl",
  "application/xhtml+xml",
  "application/xml",
  "application/javascript",
  "text/javascript",
  "image/svg+xml",
]);

export function previewable(mimeType: string | null): boolean {
  if (!mimeType) return false;
  const type = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (RUNS_IN_A_BROWSER.has(type)) return false;
  return (
    type.startsWith("image/") ||
    type.startsWith("video/") ||
    type.startsWith("audio/") ||
    type === "application/pdf" ||
    isText(type)
  );
}

/** Whether this is text somebody could reasonably edit in place. */
export function isText(mimeType: string | null): boolean {
  if (!mimeType) return false;
  const type = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    type.startsWith("text/") ||
    type === "application/json" ||
    type === "application/xml" ||
    type === "application/javascript" ||
    type === "application/x-yaml"
  );
}

/**
 * What the first bytes of a file say it is, among the few shown in place.
 *
 * `previewable` reads the type the uploader declared, which on a public upload
 * link is whatever a stranger's multipart part said. A file goes inline only
 * when its own bytes agree it is a raster picture or a PDF, and is served as
 * the type its bytes name; everything else downloads. Video and audio still
 * play in the preview, because a media element ignores the disposition.
 */
export function shownAs(head: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "image/webp";
  }
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  return null;
}
