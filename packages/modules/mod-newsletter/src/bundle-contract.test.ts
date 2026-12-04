import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

/**
 * Every module bundle may only import what the container links into it.
 *
 * `docker-entrypoint.sh` symlinks a fixed set of Core packages into each
 * unpacked bundle. Anything else resolves here — where `scripts/link-core.sh`
 * links a whole sibling checkout — and throws inside the container, taking the
 * entire module with it. Pro shipped that way for five releases because
 * nothing checked, so this checks.
 */
const LINKED_BY_THE_CONTAINER = new Set([
  "@sentrello/module-sdk",
  "@sentrello/auth",
  "@sentrello/db",
  "@sentrello/licensing-client",
  "@sentrello/email",
]);

const packageOf = (specifier: string) =>
  specifier.split("/").slice(0, 2).join("/");

test("mod-newsletter imports nothing the container will not resolve", async () => {
  const packages = `${import.meta.dir}/../..`;
  const offenders: string[] = [];

  for (const pkg of await readdir(packages)) {
    const src = `${packages}/${pkg}/src`;
    let files: string[];
    try {
      files = await readdir(src);
    } catch {
      continue;
    }
    for (const file of files.filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    )) {
      const source = await Bun.file(`${src}/${file}`).text();
      for (const match of source.matchAll(/from\s+"(@sentrello\/[^"]+)"/g)) {
        const specifier = match[1] as string;
        if (!LINKED_BY_THE_CONTAINER.has(packageOf(specifier))) {
          offenders.push(`${pkg}/${file} imports ${specifier}`);
        }
      }
    }
  }

  expect(offenders).toEqual([]);
});
