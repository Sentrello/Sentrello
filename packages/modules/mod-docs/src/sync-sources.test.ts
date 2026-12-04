import { expect, test } from "bun:test";
import { connectionFor } from "./sync";

/**
 * Which folder a version and a language are filled from.
 *
 * Versioned documentation sets and translations shipped whole — the tables,
 * the routes, the reader's two dropdowns, and the banner that tells somebody
 * arriving on three-year-old pages that they are on three-year-old pages. And
 * there was no way to put a page in any of them: the repository sync is the
 * only route into `doc_pages`, and every sync fetched the default version and
 * the default language and wrote into those. A business could add "2.0", see
 * it in the dropdown, and never get a single page into it.
 *
 * Found 2026-09-28. These are the arithmetic of the fix — no database, no
 * network, just the question "which folder is this" having one answer.
 */
const site = {
  repository: "acme/handbook",
  repositoryBranch: "main",
  repositoryPath: "docs",
  repositoryToken: null,
};

test("a site with one version in one language reads what it always read", () => {
  expect(connectionFor(site)).toEqual({
    repository: "acme/handbook",
    branch: "main",
    path: "docs",
    token: null,
  });

  // And the same when the default version and language exist but name no
  // folder of their own, which is every site that has never versioned.
  expect(
    connectionFor(
      site,
      { repositoryPath: null, repositoryBranch: null },
      { repositoryPath: null },
    ).path,
  ).toBe("docs");
});

test("a version reads its own folder, on its own branch", () => {
  expect(
    connectionFor(site, { repositoryPath: "docs/v1", repositoryBranch: null }),
  ).toEqual({
    repository: "acme/handbook",
    branch: "main",
    path: "docs/v1",
    token: null,
  });

  // Both conventions are real: a folder per version on one branch, or one
  // folder on a release branch.
  expect(
    connectionFor(site, {
      repositoryPath: null,
      repositoryBranch: "release/1",
    }),
  ).toEqual({
    repository: "acme/handbook",
    branch: "release/1",
    path: "docs",
    token: null,
  });
});

test("a language reads a folder under whichever version resolved", () => {
  expect(
    connectionFor(
      site,
      { repositoryPath: "docs/v2", repositoryBranch: null },
      { repositoryPath: "fr" },
    ).path,
  ).toBe("docs/v2/fr");

  // The language the repository is written in sits at the top of it.
  expect(
    connectionFor(
      site,
      { repositoryPath: "docs/v2", repositoryBranch: null },
      { repositoryPath: null },
    ).path,
  ).toBe("docs/v2");
});

test("a folder written with slashes round it names the same folder", () => {
  expect(
    connectionFor(
      site,
      { repositoryPath: "/docs/v2/", repositoryBranch: null },
      { repositoryPath: "/fr/" },
    ).path,
  ).toBe("docs/v2/fr");
});
