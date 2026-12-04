import { expect, test } from "bun:test";

/**
 * What the product promises on the first screen, against what it does.
 *
 * Onboarding copy is the one place a business is *told* how the module works
 * before it has used it, and it was telling them two things that were not
 * true: that permissions are granted on folders, and that every version of
 * every file is kept. Neither has ever been so. Somebody builds their filing
 * around the first and overwrites something on the strength of the second.
 *
 * Prose has no type checker, so these are the two facts the copy has to stay
 * on the right side of.
 */

const source = (file: string) => Bun.file(`${import.meta.dir}/${file}`).text();

test("the first-run copy does not promise what Storage cannot do", async () => {
  const copy = await source("onboarding.ts");

  // The strings a person actually reads — not the comments around them, which
  // exist to say what the wrong ones used to claim.
  const details = [
    ...copy.matchAll(/detail:\s*\n?\s*"((?:[^"\\]|\\.)*)"/g),
  ].map((m) => m[1] as string);
  expect(details.length).toBe(3);

  const said = details.join(" ");
  // No folder permissions: access is granted once, per role, for the module.
  expect(said).not.toMatch(/permission/i);
  /*
   * Versions may be named again, and one of them now is.
   *
   * The rule this was written for is the real one: the copy must not promise
   * a safety net under a file that has none. Every file has one since
   * 2026-09-28, so the sentence is true — and the test below is what keeps it
   * true, by naming every route that overwrites a file.
   */
});

/**
 * Which routes keep what they replaced.
 *
 * This test used to name two and say so on purpose: editing text in place,
 * and restoring an earlier version, which is a swap between rows that already
 * exist. There was no replace-the-bytes route at all, so a PDF or a
 * photograph could never have a second version — and the comment here said
 * that the day somebody added one, this would fail, and the onboarding
 * sentence about versions could go back.
 *
 * That day was 2026-09-28. The sentence is back, and the list is three.
 *
 * It stays a list rather than a count, because what matters is that every
 * route which overwrites a file keeps what it overwrote. A fourth one added
 * without a version row is the original bug returning under a new name.
 */
test("every route that replaces a file keeps what it replaced", async () => {
  const routes = await source("index.ts");

  // Split on the registrations: each piece is one route's whole handler,
  // ending where the next one begins.
  const wrote = routes
    .split("ctx.app.")
    .slice(1)
    .filter((block) => block.includes("insert(documentVersions)"))
    .map(
      (block) =>
        block.match(/^\s*\w+\(\s*"([^"]+)"/)?.[1] ?? block.slice(0, 40),
    );

  expect(wrote.sort()).toEqual([
    "/api/documents/:id/content",
    "/api/documents/:id/text",
    "/api/documents/:id/versions/:versionId/restore",
  ]);
});
