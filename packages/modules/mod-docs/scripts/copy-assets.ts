/**
 * Copies the maths and diagram libraries into the module's own assets.
 *
 * They are served from the customer's instance, never from a CDN. A
 * self-hosted product whose argument is that the data stays on the machine
 * cannot have every documentation page a customer publishes make requests to
 * somebody else's server — that is a third party learning who reads what, on
 * a page the business believes it is hosting itself, and on an instance behind
 * a company firewall it is a page where the diagrams simply never appear.
 *
 * Only the files that are actually loaded: mermaid unpacks to 83MB and one
 * built file of it is 3.4MB, which is the difference between shipping this and
 * not.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const here = dirname(new URL(import.meta.url).pathname);
const root = join(here, "..");
const out = join(root, "assets");
const modules = join(root, "node_modules");

const FILES: [from: string, to: string][] = [
  ["katex/dist/katex.min.js", "katex.min.js"],
  ["katex/dist/katex.min.css", "katex.min.css"],
  ["katex/dist/contrib/auto-render.min.js", "katex-auto-render.min.js"],
  ["mermaid/dist/mermaid.min.js", "mermaid.min.js"],
];

await rm(out, { recursive: true, force: true });
await mkdir(join(out, "fonts"), { recursive: true });

for (const [from, to] of FILES) {
  await cp(join(modules, from), join(out, to), { dereference: true });
}

// KaTeX loads its fonts by relative path from the stylesheet, so they have to
// sit beside it in a fonts/ directory or every equation renders in the
// browser's fallback serif.
const fonts = new Bun.Glob("*.woff2");
for await (const font of fonts.scan({
  cwd: join(modules, "katex/dist/fonts"),
})) {
  await cp(join(modules, "katex/dist/fonts", font), join(out, "fonts", font), {
    dereference: true,
  });
}

console.log("docs assets copied");
