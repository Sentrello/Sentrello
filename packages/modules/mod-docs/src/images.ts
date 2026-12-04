/**
 * The pictures a synced page points at, brought along with it.
 *
 * A page in a repository writes `![The settings screen](./img/settings.png)`,
 * and until now the sync copied the sentence and left the picture behind: the
 * reader got a broken image wherever the page had one. So the files a page
 * references by relative path are read from the same repository, run through
 * the platform's image pipeline, stored, and the link is rewritten to where
 * this module serves them.
 *
 * Pure here — markdown in, paths and rewritten markdown out — so the rules
 * about what counts as a reference and where it may point are testable without
 * a network. The reading lives in github.ts and the storing in sync.ts.
 */

/**
 * Raster formats only.
 *
 * SVG is left where it is: it is a document that can carry script, this
 * module has no sanitiser for one, and the platform's pipeline refuses it on
 * purpose. A page that links an SVG keeps its link and the sync says so.
 */
export const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

/** The largest single picture read from a repository: 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * The most picture read in one sync of one version and language: 50 MB.
 *
 * A docs folder is not an asset store. Past this, the remaining pictures keep
 * their original links and the sync names them, rather than one sync pulling
 * a design team's whole archive through a small server.
 */
export const MAX_SYNC_IMAGE_BYTES = 50 * 1024 * 1024;

/** Where a stored picture is served, under the site's own address. */
export function imageAddress(hash: string): string {
  return `/_assets/images/${hash}.webp`;
}

/** `![alt](target "title")`, and the same with the target in angle brackets. */
const IMAGE = /(!\[[^\]]*\]\(\s*)(<[^>]*>|[^\s)]+)([^)]*\))/g;

/**
 * Where a reference points, as a path from the docs root, or null.
 *
 * Only relative paths. An absolute address belongs to somebody else, a path
 * from the root belongs to the site's own static files, and a `..` that climbs
 * out of the docs folder is refused rather than followed: the sync reads what
 * the business pointed it at and nothing beside it.
 */
export function resolveImage(pagePath: string, target: string): string | null {
  let ref = target.replace(/^<|>$/g, "").trim();
  if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return null;
  if (ref.startsWith("/") || ref.startsWith("#")) return null;
  ref = ref.replace(/[?#].*$/, "");
  try {
    ref = decodeURI(ref);
  } catch {
    return null;
  }

  const parts = pagePath.split("/").slice(0, -1);
  for (const segment of ref.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

/** Every picture a page references by relative path. */
export function imageReferences(pagePath: string, markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(IMAGE)) {
    const path = resolveImage(pagePath, match[2] ?? "");
    if (path) found.add(path);
  }
  return [...found];
}

/** The page again, with each picture that was stored pointing at its copy. */
export function rewriteImages(
  pagePath: string,
  markdown: string,
  stored: Map<string, string>,
): string {
  return markdown.replace(
    IMAGE,
    (whole, open: string, target: string, close: string) => {
      const path = resolveImage(pagePath, target);
      const hash = path ? stored.get(path) : undefined;
      return hash ? `${open}${imageAddress(hash)}${close}` : whole;
    },
  );
}
