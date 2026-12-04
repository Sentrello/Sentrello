import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

/**
 * A bundle may only import what the container links into it.
 *
 * `docker-entrypoint.sh` symlinks a fixed set of Core packages into each
 * unpacked bundle. Anything outside that set resolves in this repository —
 * where `scripts/link-core.sh` links the whole sibling checkout — and throws
 * inside the container, which takes the entire module down with it.
 *
 * That is not a small failure: a customer paying for Pro loses deals, reports,
 * bank import and recurring invoices at once, and the only sign is a line in a
 * log. It shipped once, in v0.1.11 through v0.1.15, because nothing checked.
 */
const LINKED_BY_THE_CONTAINER = new Set([
  "@sentrello/module-sdk",
  "@sentrello/auth",
  "@sentrello/db",
  "@sentrello/licensing-client",
  "@sentrello/email",
]);

/** `@sentrello/db/portal` is `@sentrello/db`; subpaths ride on the package. */
const packageOf = (specifier: string) =>
  specifier.split("/").slice(0, 2).join("/");

test("pro-core imports nothing the container will not resolve", async () => {
  const dir = `${import.meta.dir}`;
  const files = (await readdir(dir)).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  const offenders: string[] = [];
  for (const file of files) {
    const source = await Bun.file(`${dir}/${file}`).text();
    for (const match of source.matchAll(/from\s+"(@sentrello\/[^"]+)"/g)) {
      const specifier = match[1] as string;
      if (!LINKED_BY_THE_CONTAINER.has(packageOf(specifier))) {
        offenders.push(`${file} imports ${specifier}`);
      }
    }
  }

  expect(offenders).toEqual([]);
});
