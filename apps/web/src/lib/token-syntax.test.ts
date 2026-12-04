import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A design token reached the wrong way compiles to nothing, and says nothing.
 *
 * Tailwind v4 dropped the bare `[--var]` shorthand. `gap-[--gap-stack]` is
 * still a valid *class name*, so nothing errors — it compiles to
 * `gap:--gap-stack`, which is not a CSS value, so the rule is dropped and the
 * gap is simply absent. The build is green, the test suite is green, and the
 * screen has no spacing on it.
 *
 * Found on 25 September, an hour after the tokens landed, by reading the
 * generated stylesheet rather than trusting the class name. Three files in
 * core had it and more of it was being written at the time.
 *
 * The correct form is parentheses: `gap-(--gap-stack)`.
 */
const WRONG = /-\[--[a-z-]+\]/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    // The stylesheets too, not only the screens: a module's `index.css` is
    // markup's neighbour, and the dead form written into one fails in exactly
    // the same silent way.
    else if (/\.(tsx?|css)$/.test(entry)) out.push(path);
  }
  return out;
}

test("no file reaches a token with square brackets", () => {
  const root = join(import.meta.dir, "../../../..");
  const offenders: string[] = [];
  for (const file of [
    ...walk(join(root, "apps")),
    ...walk(join(root, "packages")),
  ]) {
    if (file.endsWith("token-syntax.test.ts")) continue;
    const source = readFileSync(file, "utf8");
    for (const hit of source.match(WRONG) ?? []) {
      offenders.push(`${file.slice(root.length + 1)}: ${hit}`);
    }
  }
  expect(offenders).toEqual([]);
});

/**
 * A module that compiles its own utilities from somebody else's theme.
 *
 * A module does not read Core's stylesheet. It runs its own Tailwind pass
 * over `tailwindcss/theme.css` + `utilities.css`, so every name Core adds to
 * its theme is a name the module's build has never heard of — and there are
 * two ways that goes wrong, both of them silent:
 *
 * - **A name that does not exist emits nothing.** `border-line` compiled to
 *   no rule at all, and Tailwind leaves an uncoloured border at
 *   `currentColor`, so the hairline drew in the text colour — a white box
 *   around a panel on the dark theme.
 * - **A name that exists with a different value is worse**, because it works.
 *   `rounded-md` meant Tailwind's default 0.375rem here and 0.5rem in Core.
 *   One class, two corner radii, no error anywhere.
 *
 * Both were live on 25 September, and the first was found independently by
 * three separate sweeps of different modules — which is the tell that it is a
 * property of the build rather than of anybody's typing.
 *
 * `@sentrello/module-sdk/theme.css` is the one file both sides compile from.
 * This is what notices when a module stops importing it, or when a new
 * module never starts.
 */
test("every module compiles its sizes from the platform's own theme", () => {
  const offenders: string[] = [];
  const modules = join(import.meta.dir, "../../../../packages/modules");
  for (const pkg of readdirSync(modules)) {
    // The `mod-*` packages, which is where this has been held. The three
    // `pro-*` packages compile from Tailwind's own theme today, so both of
    // the failures described above are open in them.
    if (!pkg.startsWith("mod-")) continue;
    const css = join(modules, pkg, "ui", "src", "index.css");
    if (!existsSync(css)) continue;
    if (
      !readFileSync(css, "utf8").includes("@sentrello/module-sdk/theme.css")
    ) {
      offenders.push(pkg);
    }
  }
  expect(offenders).toEqual([]);
});
