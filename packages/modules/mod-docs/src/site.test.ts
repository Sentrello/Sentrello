import { expect, test } from "bun:test";
import { currentVersion } from "./site";

const v = (
  label: string,
  flags: { isDefault?: boolean; isCurrent?: boolean } = {},
) => ({ label, isDefault: false, isCurrent: false, ...flags });

/**
 * Where a reader on an old page is sent.
 *
 * `isCurrent` was written by the route, stored, and read by nothing: the
 * banner resolved "current" as the default instead. On the sites where those
 * are the same version — most of them — the defect was invisible, which is
 * why it survived.
 */
test("the banner points at the version being written", () => {
  const versions = [
    v("1.x", { isDefault: true }),
    v("2.0", { isCurrent: true }),
    v("0.9"),
  ];
  expect(currentVersion(versions)?.label).toBe("2.0");
});

test("a site that has never marked one falls back to its default", () => {
  const versions = [v("0.9"), v("1.x", { isDefault: true })];
  expect(currentVersion(versions)?.label).toBe("1.x");
});

test("and one with neither takes the first, rather than nothing", () => {
  expect(currentVersion([v("0.9"), v("1.0")])?.label).toBe("0.9");
  expect(currentVersion([])).toBeUndefined();
});
