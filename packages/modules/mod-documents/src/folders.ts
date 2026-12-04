/**
 * Folders, which are the part people actually think in.
 *
 * The shape is a plain parent pointer rather than a materialised path: a
 * rename then costs one row instead of every descendant, and moving a folder
 * cannot leave a path that disagrees with the tree. What it costs is that
 * every question about ancestry is a walk, so the walks live here and the
 * routes do not repeat them.
 */

export interface FolderRow {
  id: string;
  name: string;
  parentId: string | null;
}

export interface FolderNode extends FolderRow {
  children: FolderNode[];
}

/** The tree, with each level in name order. */
export function tree(rows: FolderRow[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>(
    rows.map((r) => [r.id, { ...r, children: [] }]),
  );
  const roots: FolderNode[] = [];

  for (const node of nodes.values()) {
    // A parent that is not in the list means a row nobody can reach — it hangs
    // at the root rather than vanishing, because a folder full of documents
    // that renders nowhere is how files are lost for good.
    const parent = node.parentId ? nodes.get(node.parentId) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const sort = (list: FolderNode[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const node of list) sort(node.children);
  };
  sort(roots);
  return roots;
}

/** From the root down to this folder, for a breadcrumb. */
export function pathTo(rows: FolderRow[], id: string | null): FolderRow[] {
  if (!id) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const path: FolderRow[] = [];
  const seen = new Set<string>();

  let at: string | null = id;
  while (at && !seen.has(at)) {
    seen.add(at);
    const row: FolderRow | undefined = byId.get(at);
    if (!row) break;
    path.unshift(row);
    at = row.parentId;
  }
  return path;
}

/** A folder and everything beneath it, for a delete or an archive. */
export function descendants(rows: FolderRow[], id: string): string[] {
  const children = new Map<string | null, FolderRow[]>();
  for (const row of rows) {
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }

  const out: string[] = [];
  const walk = (at: string) => {
    out.push(at);
    for (const child of children.get(at) ?? []) walk(child.id);
  };
  walk(id);
  return out;
}

/**
 * Whether a folder may be moved under a given parent.
 *
 * A folder moved inside itself, or inside one of its own children, becomes a
 * ring: it disappears from the tree, its documents go with it, and every walk
 * over it runs forever. Refusing is the whole of the fix.
 */
export function canMove(
  rows: FolderRow[],
  id: string,
  parentId: string | null,
): boolean {
  if (!parentId) return true; // the root can always take it
  if (parentId === id) return false;
  return !descendants(rows, id).includes(parentId);
}

/**
 * One segment of a path inside an archive, with nothing in it that can escape.
 *
 * A zip entry name is a path, and whoever extracts it decides what to do with
 * that path. Plenty of extractors — scripted `unzip`, most language-level zip
 * libraries, anything that joins the entry name onto a destination directory —
 * will happily write `../../../.ssh/authorized_keys` outside the folder somebody
 * chose. So the archive is built so that no entry can ask.
 *
 * Both names that reach here are somebody's typing. A document is renamed to any
 * non-empty string, and on a public upload link the name is chosen by a stranger
 * — a multipart part's `filename` is whatever the request says, with no browser
 * file picker to take the basename off it. Either one lands in the business's
 * own archive, which a member of staff then downloads and extracts.
 *
 * The folder route already refused a `/`, for exactly this reason and in those
 * words — "would come out of an archive as two folders nobody created" — and let
 * `..` straight through. The guard was right and checked the wrong character,
 * which is why this is here, at the one place every entry name is built, rather
 * than at each of the places a name is written.
 *
 * Readability is kept on purpose: spaces, accents and punctuation survive,
 * because an archive of `Reçu — Q3 (final).pdf` should still say so. What goes is
 * only what makes a path: the separators, the dot-only segments, and the leading
 * dots that hide a file.
 */
export function archiveSegment(name: string): string {
  const flattened = name
    // Both separators, because the extractor decides which one it honours.
    .replace(/[/\\]+/g, "-")
    .replace(/\0/g, "")
    // Dot runs lose their meaning once the separators are gone, and a name full
    // of `-..-..-` reads as damage rather than as a document.
    .replace(/\.{2,}/g, "")
    .replace(/-{2,}/g, "-");
  const safe = flattened.replace(/^[.\-\s]+/, "").trim();
  return safe === "" ? "unnamed" : safe.slice(0, 180);
}

/**
 * The archive path for a document, relative to the folder being downloaded.
 *
 * Every segment goes through `archiveSegment`, so no name — a folder's or a
 * document's — can put `..` or a separator into the entry path.
 */
export function archivePath(
  rows: FolderRow[],
  folderId: string | null,
  from: string | null,
  fileName: string,
): string {
  const full = pathTo(rows, folderId).map((f) => f.name);
  const base = pathTo(rows, from).length;
  return [...full.slice(base), fileName].map(archiveSegment).join("/");
}
