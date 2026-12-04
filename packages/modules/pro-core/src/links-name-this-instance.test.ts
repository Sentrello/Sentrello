import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "@sentrello/module-sdk";

/**
 * A link names this instance by its configured address, never by the one a
 * request arrived on.
 *
 * The Host header, and `Origin`, `Referer` and `X-Forwarded-Host` with it, are
 * whatever the caller sent. Three places built an absolute address from them
 * when `SENTRELLO_BASE_URL` was unset: the card page's way back, the address a
 * mailbox provider returns its code to, and the bank's way back. Each one let
 * the caller choose where it ended. The behaviour is tested beside each route;
 * this is the shape, so a fourth does not arrive.
 */
const PACKAGES = join(import.meta.dir, "..", "..");
const ROOT = join(PACKAGES, "..");

/*
 * The three `pro-*` packages. The `mod-*` ones beside them keep their own
 * version of this rule, with the three places that read the request's host on
 * purpose named in it — `packages/modules-test/links-name-the-instance.test.ts`.
 */
const ours = () =>
  sourceFiles(PACKAGES, [".ts", ".tsx"]).filter((path) =>
    path.slice(PACKAGES.length + 1).startsWith("pro-"),
  );

const FROM_THE_REQUEST =
  /req\.url\)\.origin|\.header\(\s*["'](host|origin|referer|x-forwarded-host)["']/i;

/*
 * And the configured address through Core's helper only, never the variable.
 * Seven places read it by hand, each choosing its own fallback and none of
 * them trimming a trailing slash, so `https://books.example/` sent a customer
 * to `//portal/...`. The helper is one answer for a link wanted now and one
 * for a link read later. A test sets the variable, so tests are spared.
 */
const READS_THE_VARIABLE = /env(\.|\[\s*["'])SENTRELLO_BASE_URL/;

test("there is a tree to read", () => {
  expect(ours().length).toBeGreaterThan(40);
});

test("no address is built from the request", () => {
  const found: string[] = [];
  for (const path of ours()) {
    // This repository's own files, not the workspace links to shared ones.
    if (!realpathSync(path).startsWith(realpathSync(ROOT))) continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (FROM_THE_REQUEST.test(line)) {
          found.push(`${path.slice(ROOT.length + 1)}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  expect(found, `\n    ${found.join("\n    ")}`).toEqual([]);
});

test("no source reads the base address except through Core's helper", () => {
  const found: string[] = [];
  for (const path of ours()) {
    if (!realpathSync(path).startsWith(realpathSync(ROOT))) continue;
    if (/\.test\.tsx?$/.test(path)) continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (READS_THE_VARIABLE.test(line)) {
          found.push(`${path.slice(ROOT.length + 1)}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  expect(found, `\n    ${found.join("\n    ")}`).toEqual([]);
});
