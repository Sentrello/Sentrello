import { createHash } from "node:crypto";
import { processImage } from "@sentrello/module-sdk";
import {
  IMAGE_EXTENSIONS,
  imageReferences,
  MAX_IMAGE_BYTES,
  MAX_SYNC_IMAGE_BYTES,
  rewriteImages,
} from "./images";
import type { SourceFile } from "./import";
import { trimSlashes, withoutTrailingSlashes } from "./render";

/**
 * Reading a customer's documentation out of their own repository.
 *
 * Their repo, public or private, connected from this module's settings screen:
 * authorise, choose the repository and branch, test it, then sync. The same
 * shape as connecting a payment processor — nobody edits a file on a server to
 * make it work.
 *
 * The whole GitHub surface used is three calls: one to say who the token
 * belongs to, one to list a branch's tree, one to read a file. Kept to that on
 * purpose — a token with more reach than it needs is the thing that turns a
 * documentation feature into a breach.
 */

const API = "https://api.github.com";

export interface Connection {
  /** owner/repo, as it appears in the URL. */
  repository: string;
  branch: string;
  /** Directory within the repository, e.g. "docs". Empty means the root. */
  path: string;
  /** A personal access token or an installation token. Private repos need one. */
  token?: string | null;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

function headers(token?: string | null): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    // Asked for by GitHub, and it is what appears in a customer's audit log —
    // so it says what it is rather than looking like an unknown script.
    "user-agent": "Sentrello-Docs",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/**
 * A message a person can act on.
 *
 * "404" on a private repository almost always means the token cannot see it,
 * not that it is missing — GitHub deliberately does not distinguish, and
 * repeating its answer verbatim sends people looking for a typo in a name that
 * is correct.
 */
function explain(
  status: number,
  repository: string,
  hasToken: boolean,
): string {
  if (status === 401) return "GitHub rejected the token. It may have expired.";
  if (status === 403) {
    return "GitHub refused the request. The token may lack access, or the rate limit may be spent.";
  }
  if (status === 404) {
    return hasToken
      ? `Could not find ${repository}. Check the name, and that the token has access to it — a private repository the token cannot see answers the same way as one that does not exist.`
      : `Could not find ${repository}. If it is private, add a token.`;
  }
  if (status >= 500) return "GitHub is having trouble. Try again shortly.";
  return `GitHub answered ${status}.`;
}

async function call<T>(
  url: string,
  connection: Pick<Connection, "repository" | "token">,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: headers(connection.token),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    // A firewall with no route out is a common self-hosted case and deserves
    // its own sentence rather than a stack trace.
    throw new GitHubError(
      `Could not reach GitHub: ${(err as Error).message}`,
      0,
    );
  }
  if (!response.ok) {
    throw new GitHubError(
      explain(
        response.status,
        connection.repository,
        Boolean(connection.token),
      ),
      response.status,
    );
  }
  return (await response.json()) as T;
}

export interface ConnectionCheck {
  ok: true;
  /** Who the token belongs to, so the screen can show what was connected. */
  account: string | null;
  private: boolean;
  defaultBranch: string;
  /** How many documentation files were found at the configured path. */
  files: number;
}

/** What the "Test connection" button does. */
export async function testConnection(
  connection: Connection,
): Promise<ConnectionCheck> {
  const repo = await call<{
    private: boolean;
    default_branch: string;
    owner?: { login?: string };
  }>(`${API}/repos/${connection.repository}`, connection);

  const branch = connection.branch || repo.default_branch;
  const files = await listFiles({ ...connection, branch });

  return {
    ok: true,
    account: repo.owner?.login ?? null,
    private: repo.private,
    defaultBranch: repo.default_branch,
    // The sidebar files ride along in the list, but they are not pages.
    files: files.filter((entry) => /\.mdx?$/i.test(entry.path)).length,
  };
}

interface TreeEntry {
  path: string;
  type: string;
  size?: number;
}

/**
 * The biggest file worth reading.
 *
 * A documentation page is prose. Something far larger in a docs directory is a
 * generated dump or a binary that slipped in, and reading it would spend the
 * sync's time and the instance's memory on something nobody will ever open.
 */
const MAX_FILE_BYTES = 512 * 1024;

/** Every markdown file under the configured path, in one request. */
export async function listFiles(connection: Connection): Promise<TreeEntry[]> {
  return pagesIn(await listTree(connection));
}

/** The pages and sidebar files out of a tree listing. */
function pagesIn(entries: TreeEntry[]): TreeEntry[] {
  return entries.filter((entry) => {
    const name = entry.path.split("/").pop() ?? "";
    if (name === "_category_.json") return true;
    if (!/\.mdx?$/i.test(name)) return false;
    return (entry.size ?? 0) <= MAX_FILE_BYTES;
  });
}

/** Every file under the configured path, in one request. */
async function listTree(connection: Connection): Promise<TreeEntry[]> {
  const tree = await call<{ tree: TreeEntry[]; truncated: boolean }>(
    `${API}/repos/${connection.repository}/git/trees/${encodeURIComponent(
      connection.branch,
    )}?recursive=1`,
    connection,
  );

  if (tree.truncated) {
    // GitHub caps a tree response. Saying so beats importing most of a site
    // and leaving somebody to notice which pages are missing.
    throw new GitHubError(
      "The repository is too large to list in one request. Point the docs path at a subdirectory.",
      0,
    );
  }

  const prefix = trimSlashes(connection.path);
  return tree.tree.filter(
    (entry) =>
      entry.type === "blob" && (!prefix || entry.path.startsWith(`${prefix}/`)),
  );
}

/**
 * Where a file's contents come from.
 *
 * The API allows sixty requests an hour to an unauthenticated caller, and this
 * needs one per file. A site of twenty-five pages therefore spends half its
 * hourly allowance on a single sync, and the job that runs every hour fails
 * for the rest of the day with "GitHub refused the request" — which reads like
 * a broken token on a repository that never needed one.
 *
 * So a public repository is read from raw.githubusercontent.com, which serves
 * the same bytes and is not counted against that allowance. Only the tree
 * listing goes through the API, and that is one request either way.
 *
 * A private repository has no such route: it needs the token, and a token
 * raises the allowance to five thousand an hour, which no documentation site
 * will reach.
 */
const RAW = "https://raw.githubusercontent.com";

async function readPublicFile(
  connection: Connection,
  path: string,
): Promise<string | undefined> {
  return (await readPublicBytes(connection, path, MAX_FILE_BYTES))?.toString(
    "utf8",
  );
}

/**
 * A response's body, or nothing once it passes `most` bytes.
 *
 * The size a listing gives is the repository's word for the file; the body is
 * what actually arrives. Counted off the stream, so a file that turns out
 * larger than it said is dropped at the cap rather than held whole first.
 */
export async function cappedBody(
  response: Response,
  most: number,
): Promise<Buffer | undefined> {
  if (!response.body) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > most) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

async function readPublicBytes(
  connection: Connection,
  path: string,
  most: number = MAX_IMAGE_BYTES,
): Promise<Buffer | undefined> {
  const url = `${RAW}/${connection.repository}/${encodeURIComponent(
    connection.branch,
  )}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const response = await fetch(url, {
    headers: { "user-agent": "Sentrello-Docs" },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  return cappedBody(response, most);
}

/**
 * A file's bytes through the API, for a private repository.
 *
 * The raw media type rather than the JSON one: the JSON answer stops carrying
 * content past a megabyte, and a screenshot is often more than that.
 */
async function readPrivateBytes(
  connection: Connection,
  path: string,
): Promise<Buffer | undefined> {
  const response = await fetch(
    `${API}/repos/${connection.repository}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?ref=${encodeURIComponent(connection.branch)}`,
    {
      headers: {
        ...headers(connection.token),
        accept: "application/vnd.github.raw",
      },
      signal: AbortSignal.timeout(20_000),
    },
  ).catch(() => undefined);
  if (!response?.ok) return undefined;
  return cappedBody(response, MAX_IMAGE_BYTES);
}

/** A picture a page references, as it will be stored and served. */
export interface SyncedImage {
  /** SHA-256 of the stored bytes, which is also its address. */
  hash: string;
  bytes: Uint8Array;
}

export interface FetchedRepository {
  files: SourceFile[];
  images: SyncedImage[];
  /** Pictures that were referenced and not brought across, and why. */
  problems: string[];
}

/** Reads every page, then every picture the pages point at. */
export async function fetchRepository(
  connection: Connection,
): Promise<FetchedRepository> {
  const tree = await listTree(connection);
  const files = await readPages(connection, pagesIn(tree));
  const prefix = trimSlashes(connection.path);
  const relative = (path: string) =>
    prefix ? path.slice(prefix.length + 1) : path;

  // Only what the listing has: a reference is a path into this tree, never a
  // way of asking GitHub for something else.
  const inTree = new Map(tree.map((entry) => [relative(entry.path), entry]));
  const problems: string[] = [];
  const stored = new Map<string, string>();
  const images = new Map<string, SyncedImage>();
  let spent = 0;

  for (const file of files) {
    if (!/\.mdx?$/i.test(file.path)) continue;
    for (const path of imageReferences(file.path, file.content)) {
      if (stored.has(path)) continue;
      const entry = inTree.get(path);
      if (!entry) {
        problems.push(`${file.path}: ${path} is not in the repository`);
        continue;
      }
      if (!IMAGE_EXTENSIONS.test(path)) {
        problems.push(
          `${file.path}: ${path} was not copied — only PNG, JPEG, GIF and WebP pictures are`,
        );
        continue;
      }
      const size = entry.size ?? 0;
      if (size > MAX_IMAGE_BYTES) {
        problems.push(`${file.path}: ${path} is over 5 MB and was not copied`);
        continue;
      }
      if (spent + size > MAX_SYNC_IMAGE_BYTES) {
        problems.push(
          `${file.path}: ${path} was not copied — this sync reached its 50 MB of pictures`,
        );
        continue;
      }

      const raw = connection.token
        ? await readPrivateBytes(connection, entry.path)
        : await readPublicBytes(connection, entry.path);
      if (!raw) {
        problems.push(`${file.path}: ${path} could not be read`);
        continue;
      }
      spent += raw.byteLength;
      try {
        const processed = await processImage(new Uint8Array(raw), {
          maxEdge: 2400,
          maxBytes: MAX_IMAGE_BYTES,
        });
        const hash = createHash("sha256").update(processed.bytes).digest("hex");
        stored.set(path, hash);
        images.set(hash, { hash, bytes: processed.bytes });
      } catch (err) {
        problems.push(`${file.path}: ${path} — ${(err as Error).message}`);
      }
    }
  }

  return {
    files: files.map((file) =>
      /\.mdx?$/i.test(file.path)
        ? { ...file, content: rewriteImages(file.path, file.content, stored) }
        : file,
    ),
    images: [...images.values()],
    problems,
  };
}

/** Reads the pages found, and hands back paths relative to the docs root. */
async function readPages(
  connection: Connection,
  entries: TreeEntry[],
): Promise<SourceFile[]> {
  const prefix = trimSlashes(connection.path);
  const out: SourceFile[] = [];

  // Sequential, not all at once. A repository with three hundred pages would
  // otherwise open three hundred connections from a customer's small server
  // and be rate-limited for its trouble.
  for (const entry of entries) {
    const relative = prefix ? entry.path.slice(prefix.length + 1) : entry.path;

    if (!connection.token) {
      const content = await readPublicFile(connection, entry.path);
      // A file the CDN will not serve is skipped rather than failing the whole
      // sync: one unreadable page should not take the other two hundred down.
      if (content !== undefined) out.push({ path: relative, content });
      continue;
    }

    const raw = await call<{ content?: string; encoding?: string }>(
      `${API}/repos/${connection.repository}/contents/${entry.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}?ref=${encodeURIComponent(connection.branch)}`,
      connection,
    );
    if (raw.encoding !== "base64" || typeof raw.content !== "string") continue;
    out.push({
      path: relative,
      content: Buffer.from(raw.content, "base64").toString("utf8"),
    });
  }
  return out;
}

/** owner/repo, from whatever a person pasted into the box. */
export function normaliseRepository(input: string): string | null {
  const trimmed = withoutTrailingSlashes(input.trim().replace(/\.git$/, ""));
  // A full URL is what people paste, because it is what the address bar holds.
  const url = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i);
  const candidate = url?.[1] ?? trimmed;
  return /^[\w.-]+\/[\w.-]+$/.test(candidate) ? candidate : null;
}
