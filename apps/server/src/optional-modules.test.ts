import { expect, test } from "bun:test";
import { isNotInstalled, moduleLabel } from "./optional-modules";

/**
 * A bundle that is absent and a bundle that is broken used to look identical,
 * and the difference is a business either not having a module or having one
 * that silently does nothing.
 */

test("a module nobody installed is not a failure", () => {
  for (const message of [
    "Cannot find module '@sentrello/mod-scheduling' from '/srv/Sentrello/apps/server/src/index.ts'",
    "Cannot find package '@sentrello/mod-scheduling' from '/srv/Sentrello'",
  ]) {
    expect(isNotInstalled("@sentrello/mod-scheduling", message)).toBe(true);
  }
});

test("a module that cannot find what it needs is a failure", () => {
  // This exact one: `pro-core` was linked into our own instance and could not resolve
  // `@sentrello/email`, so it was skipped as though it had never been installed.
  expect(
    isNotInstalled(
      "@sentrello/pro-core",
      "Cannot find module '@sentrello/email' from '/srv/Pro/packages/pro-core/src/invoicing.ts'",
    ),
  ).toBe(false);

  expect(
    isNotInstalled("@sentrello/pro-core", "SyntaxError: Unexpected token"),
  ).toBe(false);
});

/**
 * The till is called the till.
 *
 * The Modules screen named each module after its first menu entry, and the
 * till's kitchen screen sorts above the till itself, so it was listed as
 * "Pass" beside a menu that calls it the till everywhere else.
 */
test("a module is named after its own entry, not whichever sorts first", () => {
  const nav = [
    { id: "pos-pass", label: "Pass", moduleId: "pos" },
    { id: "pos", label: "Till", moduleId: "pos" },
    { id: "appointments", label: "Booking", moduleId: "scheduling" },
  ];
  expect(moduleLabel(nav, "pos")).toBe("Till");
  // No entry shares the module's id: its first, as before.
  expect(moduleLabel(nav, "scheduling")).toBe("Booking");
  expect(moduleLabel(nav, "nothing")).toBe("nothing");
});
