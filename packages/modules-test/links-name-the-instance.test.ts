import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";

/**
 * Every absolute link names the configured address, never the request's.
 *
 * A booking's manage link, a calendar feed, a checkout's way back, a
 * newsletter's confirmation and a short link's card each took
 * `SENTRELLO_BASE_URL ?? new URL(c.req.url).origin`, or the request's origin
 * outright, and `c.req.url` is built from the Host header. Whoever sent the
 * request chose the domain in a link we then mailed or handed to a payment
 * processor. Found 13 October 2026; the address comes from
 * `@sentrello/db/base-url` now, and this is what stops another copy.
 */
const ROOT = join(import.meta.dir, "..", "..");
const PACKAGES = join(ROOT, "packages", "modules");

/*
 * Where the request's own host is read on purpose, and why each builds no
 * link that leaves the response it was asked for.
 */
const MAY_READ_HOST = new Set([
  // Which documentation site this hostname is; matched against the table.
  "packages/modules/mod-docs/src/index.ts",
  // Which verified domain a short link arrived on; matched against the table.
  "packages/modules/mod-links/src/redirect.ts",
  // A canonical and a sitemap naming the address the reader typed, said back
  // only to that reader: a storefront answers on more than one hostname.
  "packages/modules/mod-shop/src/storefront-host.ts",
]);

const own = () =>
  sourceFiles(PACKAGES, [".ts", ".tsx"])
    // This repository's own files only: `packages/` holds workspace links to
    // the shared ones and the walk follows them.
    .filter((path) => realpathSync(path).startsWith(realpathSync(ROOT)))
    // The `mod-*` family: see `families.ts` for why a guard here names one.
    // The `pro-*` packages keep theirs in `pro-core`.
    .filter((path) => path.slice(PACKAGES.length + 1).startsWith("mod-"))
    .map((path) => ({
      path: path.slice(ROOT.length + 1),
      text: readFileSync(path, "utf8"),
    }));

test("there is a tree to read", () => {
  // A scan over nothing passes every assertion below it.
  expect(own().length).toBeGreaterThan(80);
});

test("no source reads the base address except through the helper", () => {
  const offenders = own()
    .filter(({ text }) => text.includes("process.env.SENTRELLO_BASE_URL"))
    .map(({ path }) => path);
  expect(offenders).toEqual([]);
});

test("no source builds an address from the request", () => {
  const offenders: string[] = [];
  for (const { path, text } of own()) {
    if (
      /new URL\(\s*c\.req\.url\s*\)\.origin/.test(text) ||
      /x-forwarded-host/i.test(text) ||
      (!MAY_READ_HOST.has(path) &&
        (/header\(\s*["']host["']\s*\)/i.test(text) ||
          /\brequestOrigin\(/.test(text)))
    ) {
      offenders.push(path);
    }
  }
  expect(offenders).toEqual([]);
});
