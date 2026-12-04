import { expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";

/**
 * What has to be in the bundle for this module to work on a customer's server.
 *
 * The screens were shipped once without the stylesheet beside them — a green
 * build and a wrong artefact, invisible until somebody opened the product. The
 * same shape of mistake is available here and costs more: the maths and diagram
 * libraries are served by this module rather than fetched from a CDN, so a
 * bundle built without them is a documentation site where every equation and
 * every diagram silently fails to load.
 *
 * These read the build script, because the script is what decides.
 *
 * They used to read `.github/workflows/release.yml`, which was where these
 * lines lived. They are in `scripts/build-bundles.sh` now — the workflow
 * calls it, so a person can cut a release without GitHub — and these follow
 * the lines rather than the file that used to hold them.
 */
const workflow = `${import.meta.dir}/../../../../scripts/build-bundles.sh`;

test("the bundle carries the files this module serves itself", async () => {
  const yaml = await Bun.file(workflow).text();
  expect(yaml).toContain(
    '[ -d "$pkg/assets" ] && cp -R "$pkg/assets" "$stage/"',
  );
});

test("the assets this module serves are actually present to be copied", async () => {
  // `bun run build:assets` puts them there. A checkout that has never run it
  // fails here rather than at a reader's browser.
  const assets = `${import.meta.dir}/../assets`;
  const names = await readdir(assets).catch(() => [] as string[]);
  for (const required of [
    "katex.min.js",
    "katex.min.css",
    "katex-auto-render.min.js",
    "mermaid.min.js",
  ]) {
    expect(names).toContain(required);
  }

  // KaTeX loads its fonts by relative path from its stylesheet, so they have
  // to sit in a fonts/ directory beside it or every equation renders in the
  // browser's fallback serif.
  const fonts = await readdir(`${assets}/fonts`).catch(() => [] as string[]);
  expect(fonts.filter((f) => f.endsWith(".woff2")).length).toBeGreaterThan(10);
});

test("no asset is an empty file", async () => {
  // A copy that half-happened leaves a file that exists and does nothing.
  const assets = `${import.meta.dir}/../assets`;
  for (const name of await readdir(assets)) {
    const info = await stat(`${assets}/${name}`);
    if (info.isDirectory()) continue;
    expect({ name, empty: info.size === 0 }).toEqual({ name, empty: false });
  }
});

/**
 * Every module bundle may only import what the container links into it.
 * Anything else resolves in this checkout and throws inside the container,
 * taking the module with it.
 */
const LINKED_BY_THE_CONTAINER = new Set([
  "@sentrello/module-sdk",
  "@sentrello/auth",
  "@sentrello/db",
  "@sentrello/licensing-client",
  "@sentrello/email",
]);

test("mod-docs imports nothing the container will not resolve", async () => {
  const src = `${import.meta.dir}`;
  const offenders: string[] = [];
  for (const file of await readdir(src)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = await Bun.file(`${src}/${file}`).text();
    for (const match of source.matchAll(/from\s+"(@sentrello\/[^"]+)"/g)) {
      const specifier = match[1] as string;
      const pkg = specifier.split("/").slice(0, 2).join("/");
      if (!LINKED_BY_THE_CONTAINER.has(pkg)) {
        offenders.push(`${file} imports ${specifier}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("its own dependencies travel in the bundle's package.json", async () => {
  // markdown-it and the rest are not linked by the container, so they have to
  // be real dependencies that the entrypoint installs — not devDependencies,
  // which the bundle does not carry.
  const manifest = await Bun.file(`${import.meta.dir}/../package.json`).json();
  for (const required of [
    "markdown-it",
    "markdown-it-container",
    "markdown-it-anchor",
    "prismjs",
  ]) {
    expect(Object.keys(manifest.dependencies ?? {})).toContain(required);
  }
});

test("the build vendors npm dependencies into the bundle", async () => {
  // The container links the host's @sentrello packages into a bundle and
  // nothing else. This is the first module with dependencies of its own, so
  // without this step it would import markdown-it on a customer's server and
  // fail — the whole module dark, with a resolution error nobody outside the
  // container ever sees.
  const yaml = await Bun.file(workflow).text();
  expect(yaml).toContain("bun install --production --no-save --ignore-scripts");
});
