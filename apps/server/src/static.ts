import { resolve, sep } from "node:path";
import type { SentrelloApp } from "@sentrello/module-sdk";

/**
 * What the application shell may load, and from where.
 *
 * The shell carried `frame-ancestors 'none'` and nothing else, so React's
 * escaping was the only thing between a mistake in a screen and somebody
 * else's script running in a signed-in session. This is the second layer:
 * scripts come from this instance or they do not run.
 *
 * **The one inline script is named by its hash, not waved through.** The
 * built `index.html` sets the theme before first paint, inline, because a
 * file fetched for it would arrive after the white flash it exists to
 * prevent. `'unsafe-inline'` would permit that script and every injected one
 * beside it; a hash of the script as built permits that script.
 *
 * **Styles are allowed inline, and pictures from any https address, for the
 * previews.** A newsletter or a docs page is previewed in a sandboxed frame
 * filled from `srcdoc`, and such a frame inherits this policy. An email is
 * styled with `style` attributes and a `<style>` block or it is not styled,
 * and it shows pictures from wherever the business keeps them, so without
 * these two the preview would stop being what arrives. Nothing in a preview
 * can run: the frame's sandbox forbids scripts, and so does this.
 *
 * A module's screens are `/modules/<id>/ui.js` and `ui.css` on this instance,
 * which `'self'` covers. Pages meant to be framed elsewhere are not the shell
 * and send headers of their own.
 */
export function shellPolicy(html: string): string {
  const hashes: string[] = [];
  // Inline only: a script with a `src` is fetched, and `'self'` decides it.
  // The end tag is matched the way a browser reads it, where `</script >`
  // closes a script too; stopping short would hash more than the script.
  for (const [, attributes, body] of html.matchAll(
    /<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi,
  )) {
    if (/\bsrc\s*=/i.test(attributes ?? "") || !body) continue;
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("base64");
    hashes.push(`'sha256-${digest}'`);
  }
  return [
    "default-src 'self'",
    ["script-src 'self'", ...hashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Serves the built SPA. Registered last, after every module's routes, so it
 * only ever sees paths nothing else claimed.
 *
 * Unknown paths fall back to index.html because the client owns routing — but
 * never for /api, where a 404 must stay a 404 rather than returning HTML to
 * something expecting JSON.
 */
export function serveWeb(app: SentrelloApp, distDir?: string) {
  const root = resolve(
    distDir ??
      process.env.SENTRELLO_WEB_DIST ??
      `${import.meta.dir}/../../web/dist`,
  );

  /*
   * Worked out from the file as it is on disk, and again when the file
   * changes: a rebuilt shell has a different inline script only if somebody
   * edited it, but a policy naming the old one would leave every screen with
   * no theme and an error in the console, which is a bad way to find out.
   */
  let known: { at: number; policy: string } | null = null;
  const shell = async (file: ReturnType<typeof Bun.file>) => {
    if (known?.at !== file.lastModified) {
      known = { at: file.lastModified, policy: shellPolicy(await file.text()) };
    }
    return new Response(file, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "content-security-policy": known.policy,
      },
    });
  };
  const indexPath = resolve(root, "index.html");

  app.get("*", async (c) => {
    /*
     * `/%zz` is not an address: its escape cannot be decoded, so it names no
     * file and no screen. Answered here, the way the host answers the same
     * escape on an API route, rather than left to throw: a host that mounts
     * this without the server's error handler answered 500.
     */
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.json({ error: "not found" }, 404);
    }
    if (pathname.startsWith("/api/")) return c.notFound();

    const requested = resolve(root, `.${pathname}`);
    // resolve() collapses ../ — anything that escapes the dist directory is a
    // traversal attempt, not a missing asset.
    const inside = requested === root || requested.startsWith(root + sep);

    if (inside) {
      const file = Bun.file(requested);
      if (await file.exists()) {
        /*
         * The service worker is never cached by the browser's own cache.
         *
         * It is the thing that decides what everything else is allowed to
         * remember, so a stale copy of it is a business that cannot be updated
         * by any means it knows about. Browsers already bypass the HTTP cache
         * when checking for a new worker; saying so as well costs nothing and
         * removes the question.
         */
        if (pathname === "/sw.js") {
          return new Response(file, {
            headers: { "cache-control": "no-cache" },
          });
        }
        /*
         * Hashed assets may be kept as long as anything likes: the name
         * changes when the contents do, so a cached one is the right one.
         */
        if (pathname.startsWith("/assets/")) {
          return new Response(file, {
            headers: { "cache-control": "public, max-age=31536000, immutable" },
          });
        }
        // Asked for by name, the shell is still the shell.
        if (requested === indexPath) return shell(file);
        return new Response(file);
      }
    }

    /*
     * The shell is revalidated every time, for the same reason `/sw.js` is.
     *
     * It carries no hash of its own and names which hashed assets to load, so
     * a browser holding an old copy loads an old application — and keeps doing
     * it, because nothing in that copy knows a newer one exists. It went out
     * with no `cache-control` at all, which leaves the decision to whatever
     * each browser does with a document that has no directive and no
     * validator: usually a refetch, sometimes not, and never something to rely
     * on for a business that has just run `sentrello update`.
     *
     * The service worker already answers navigations network-first, so this
     * changes nothing for anybody it controls. It is for the first visit, the
     * browser where it never registered, and the one where somebody cleared
     * it — which is exactly the case nobody tests and everybody eventually
     * hits.
     */
    const index = Bun.file(indexPath);
    if (await index.exists()) return shell(index);
    return c.notFound();
  });
}
