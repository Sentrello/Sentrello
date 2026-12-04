import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles, unregisteredRequests } from "@sentrello/module-sdk";

/**
 * Every request a module's screens make reaches a route that exists.
 *
 * The opposite question to `reachable.test.ts`, and it catches what that one
 * cannot: not a feature nobody can get to, but a **button that answers 404**.
 * Both of the first two found were here — Shop's settings save sent PATCH to a
 * route registered only as PUT, and Remove on every discount sent a DELETE
 * that had never existed. Each had tests on the route and tests on the screen,
 * and each used the verb its own side already used.
 *
 * A module's screens call its own routes and Core's — `/api/users` for the
 * people on the team, `/api/contacts` for a customer — so Core's routes are
 * part of the answer, and without them the check is skipped rather than run
 * half-blind.
 */
const packagesDir = join(import.meta.dir, "..", "modules");
const core = join(import.meta.dir, "..", "..");

const coreRouteDirs = [
  join(core, "apps/server/src"),
  join(core, "packages/auth/src"),
  ...(existsSync(join(core, "packages/modules-free"))
    ? readdirSync(join(core, "packages/modules-free"))
        .map((m) => join(core, "packages/modules-free", m, "src"))
        .filter(existsSync)
    : []),
];

/** Requests answered by something other than a module of ours. */
const ANSWERED_ELSEWHERE: Record<string, string> = {
  "api/auth/*": "Better Auth's own tree",
  "api/_meta": "the host itself, not a module",
};

const packages = readdirSync(packagesDir).filter((name) =>
  existsSync(join(packagesDir, name, "ui/src")),
);

test("there are modules with screens to check, and a core to check them against", () => {
  expect(packages.length).toBeGreaterThan(1);
  /*
   * And Core is actually beside us.
   *
   * Each per-module test below returns early without it — as a *pass*, which is
   * what a bare `return` is — so a missing checkout would report every module as
   * clean without reading a route. CI checks Core out by name, so absent here
   * means the workflow changed, and that is worth a red.
   */
  expect(
    existsSync(join(core, "apps/server/src")),
    `no Core checkout at ${core}, so nothing below compared anything`,
  ).toBe(true);
});

test.each(packages)("%s: every request reaches a route", (name) => {
  if (!existsSync(join(core, "apps/server/src"))) return;

  const routeFiles = [
    ...coreRouteDirs,
    // Every module here, not only this one: a screen may link to another
    // module's route, and reporting that as missing would be a false alarm.
    ...readdirSync(packagesDir)
      .map((m) => join(packagesDir, m, "src"))
      .filter(existsSync),
  ].flatMap((d) => sourceFiles(d, [".ts"]));

  expect(routeFiles.length).toBeGreaterThan(50);

  expect(
    unregisteredRequests({
      routeFiles,
      screenFiles: sourceFiles(join(packagesDir, name, "ui/src"), [
        ".ts",
        ".tsx",
      ]),
      answeredElsewhere: ANSWERED_ELSEWHERE,
    }),
  ).toEqual([]);
});
