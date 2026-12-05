import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findViolations,
  isExcludedPath,
  scanAddedLines,
  scanCommitMessages,
} from "./trace-guard";

// Built from parts for the same reason trace-guard.ts itself is: this
// project's own private checks scan its public tree for these words, and a
// fixture that spells one out becomes exactly the leak this file exists to
// catch.
const VENDOR = "cla" + "ude";
const MAKER = "ant" + "hropic";
const OTHER_ASSISTANT = "cop" + "ilot";
const INSTRUCTIONS_FILE = "CLA" + "UDE.md";
const SKILL_OUTPUT_DIR = "." + "super" + "powers";
const cap = (s: string) => s[0]?.toUpperCase() + s.slice(1);

/** The same diff, but as git writes it when the file is new. */
function newFile(file: string, ...lines: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function added(file: string, ...lines: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 0000000..1111111 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

// --- Must refuse: real trailers pulled from this project's reflog, before
// the filter-branch that stripped them (Sentrello commits ebf7447, 0048e70,
// d70ab98). ---
describe("refuses tool and vendor traces", () => {
  test("a real co-author + vendor-session trailer pair", () => {
    const msg = [
      "fix(module-sdk): the reachability sweep couldn't see useListQuery's own fetch",
      "",
      "A screen whose only reason to touch a list route is useListQuery(...)",
      "names the resource, not a literal /api/ path.",
      "",
      `Co-Authored-By: ${cap(VENDOR)} Opus 5 <noreply@${MAKER}.com>`,
      `${cap(VENDOR)}-Session: https://${VENDOR}.ai/code/session_018HSM8URURJoVoEWQk9RJVM`,
    ].join("\n");
    expect(scanCommitMessages([msg]).length).toBeGreaterThan(0);
  });

  test("a Co-Authored-By trailer with no vendor mention at all is still refused", () => {
    // "co-author and session trailers of any kind" — the rule is not keyed
    // to any particular vocabulary, so a human co-author trailer must
    // refuse too.
    const msg = "fix: tidy up\n\nCo-Authored-By: Jane Human <jane@example.com>";
    expect(scanCommitMessages([msg]).length).toBeGreaterThan(0);
  });

  // Both trailer rules anchored to the start of a line, so anything at all in
  // front of the keyword walked straight past them. Every shape below is one
  // a person actually writes: a trailer pasted into a markdown file, a commit
  // message quoted in a release note, a trailer surviving inside a block
  // comment. A guard that refuses `Co-Authored-By:` and waves through
  // `<!-- Co-Authored-By: -->` is not enforcing the rule it claims to.
  test("a co-author trailer hidden behind a markdown comment marker", () => {
    const diff = added(
      "docs/site/releases/v0-9-0.md",
      "<!-- Co-Authored-By: Jane Human <jane@example.com> -->",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a co-author trailer inside a block comment", () => {
    const diff = added(
      "apps/server/src/index.ts",
      " * Co-Authored-By: Jane Human <jane@example.com>",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a co-author trailer in a quoted commit message", () => {
    const diff = added(
      "docs/site/releases/v0-9-0.md",
      "> Co-Authored-By: Jane Human <jane@example.com>",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a session trailer behind a line comment", () => {
    const diff = added(
      "scripts/release.sh",
      "# Build-Session: https://example.invalid/s/018HSM8URURJoVoEWQk9RJVM",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a trailer behind two stacked markers", () => {
    expect(
      findViolations("<!-- > Co-Authored-By: Jane <jane@example.com> -->")
        .length,
    ).toBeGreaterThan(0);
  });

  test("a bare session id with no trailer keyword", () => {
    expect(
      findViolations("started from session_018HSM8URURJoVoEWQk9RJVM").length,
    ).toBeGreaterThan(0);
  });

  test('"generated with" plus an assistant name, in a commit body', () => {
    const msg = `chore: bump deps\n\nGenerated with ${cap(VENDOR)} Code.`;
    expect(scanCommitMessages([msg]).length).toBeGreaterThan(0);
  });

  test("a vendor name landing in a code comment (added line)", () => {
    const diff = added(
      "apps/server/src/index.ts",
      `// wired up by ${cap(MAKER)}'s ${cap(VENDOR)} for now`,
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a second assistant's name is refused the same way", () => {
    const diff = added(
      "apps/web/src/index.tsx",
      `// suggested by ${cap(OTHER_ASSISTANT)} and never checked`,
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });
});

// --- Must refuse: real process vocabulary pulled from this repository's
// history before commit e9507b3 ("fix(docs): comments named the process
// instead of the code"), which cleaned it up. ---
describe("refuses a tooling tag", () => {
  const MARK = "pony" + "tail";
  test("a shortcut tagged with the tool's name, in a comment", () => {
    expect(
      findViolations(`// ${MARK}: per-process; a second server needs Postgres`),
    ).toHaveLength(1);
    expect(
      findViolations(` * ${cap(MARK)}: scan-and-filter for now`),
    ).toHaveLength(1);
  });
  test("its terse-mode label", () => {
    expect(findViolations(`${"cave" + "man"} mode on`)).toHaveLength(1);
  });
  test("a comment that opens with the generic shortcut marker", () => {
    expect(
      findViolations("    // shortcut: only name and type are checked"),
    ).toHaveLength(1);
    expect(findViolations(" * Shortcut: one request per row")).toHaveLength(1);
    expect(findViolations("# shortcut: no retry yet")).toHaveLength(1);
  });
  test("a keyboard shortcut in prose is not a tag", () => {
    expect(findViolations("Press the keyboard shortcut: Ctrl+K")).toEqual([]);
    expect(findViolations("// Known limit: per-process only")).toEqual([]);
  });
  test("the hair tie, without the colon, is a product", () => {
    expect(findViolations(`a velvet ${MARK} holder, in stock`)).toEqual([]);
  });
});

describe("refuses process vocabulary", () => {
  test('a literal test name carrying "(Ruling 18)"', () => {
    const diff = added(
      "apps/server/src/auth.test.ts",
      'test("a locked account whose suspension lookup throws is still refused for the lock (Ruling 18)", async () => {',
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('a comment citing "Ruling 39"', () => {
    const diff = added(
      "apps/web/src/tabs.tsx",
      " * exercised through the rendered component, per Ruling 39.",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('"Task 3c" in a comment', () => {
    const diff = added(
      "apps/server/src/lock.ts",
      " * steps above — factored out here because Task 3c needs the same starting",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('"Packet 03" in an env comment', () => {
    const diff = added(
      ".env.example",
      "SENTRELLO_LICENSE_SERVER_URL=https://sentrello.com   # used for daily refresh (Packet 03)",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('"Build Plan §6.1" reference', () => {
    const diff = added(
      "packages/auth/src/hono.ts",
      "      // Better Auth's organization IS the tenant boundary from Build Plan §6.1;",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('"Phase 3" in a comment', () => {
    const diff = added(
      "apps/web/src/plan.tsx",
      " * Everything else about Phase 3 is tested by pulling the decision out of the",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('lettered "Group A" reference (found live in Pro/purchases.ts)', () => {
    const diff = added(
      "packages/pro-accounting/src/purchases.ts",
      " * Group A before banking resolved it. Imported from `@sentrello/db/ledger`",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test('"finishing review" mention', () => {
    const msg =
      "chore: notes\n\nCaught in finishing review before this went out.";
    expect(scanCommitMessages([msg]).length).toBeGreaterThan(0);
  });

  test("an internal review mention", () => {
    const msg = "fix: tighten validation\n\nFlagged in internal review.";
    expect(scanCommitMessages([msg]).length).toBeGreaterThan(0);
  });
});

// --- Must pass: the two published-standard citations the sweep found, which
// must never be mistaken for an unpublished internal doc. ---
describe("permits regulatory and standards citations", () => {
  test("HIPAA §164.312", () => {
    const diff = added(
      "packages/db/src/security-events.ts",
      "// Somebody opened a record that may hold health information. §164.312(b).",
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });

  test("NIST SP 800-63B §5.1.1.2", () => {
    const diff = added(
      "packages/auth/src/weak-passwords.ts",
      " * NIST SP 800-63B §5.1.1.2 asks that a chosen password be compared against a",
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });
});

// --- Must pass: ordinary English, including near-misses pulled from the
// actual, already-clean, current repository. ---
describe("permits ordinary English near-misses", () => {
  test('"this task queue" — task with no number', () => {
    expect(findViolations("this task queue is drained every minute")).toEqual(
      [],
    );
  });

  test('"the first phase of the import" — phase with no number', () => {
    expect(
      findViolations(
        "the first phase of the import writes rows, the second verifies them",
      ),
    ).toEqual([]);
  });

  test('"a task force" — task with no number', () => {
    expect(
      findViolations("assembled a task force to chase the outage"),
    ).toEqual([]);
  });

  test('a real, current test name: "a task due today reads as today, whatever the hour"', () => {
    expect(
      findViolations("a task due today reads as today, whatever the hour"),
    ).toEqual([]);
  });

  test('a real, current test name: "a group with members lists them, and does not claim to be empty"', () => {
    expect(
      findViolations(
        "a group with members lists them, and does not claim to be empty",
      ),
    ).toEqual([]);
  });

  test('a real, current test name: "task actions cannot reach into another organization"', () => {
    expect(
      findViolations("task actions cannot reach into another organization"),
    ).toEqual([]);
  });

  test('"code review" (CODE_OF_CONDUCT.md) is not "internal review" or "finishing review"', () => {
    expect(
      findViolations(
        "commit messages, code review, and any Sentrello space online or in person",
      ),
    ).toEqual([]);
  });

  test('"round-robin" / "round trip" style wording stays out of scope', () => {
    expect(
      findViolations("retried with round-robin backoff on the round trip"),
    ).toEqual([]);
  });

  test("an ordinary reviewer mention", () => {
    expect(findViolations("caught by a reviewer before any push")).toEqual([]);
  });

  /*
   * This used to assert the opposite — that naming the instructions file was
   * a false positive to be tolerated. That exemption is what let a comment
   * saying "see <that file>'s build order" reach the public repository on
   * 2026-09-16, pushed and unnoticed until a sibling repository's stricter
   * check found it. Naming the file tells a reader it exists, which is the
   * thing the rule forbids; the files that must contain the string are exempt
   * by path instead.
   */
  test("naming this project's own local instructions file IS a vendor mention", () => {
    expect(
      findViolations(
        `A test rather than a note in ${INSTRUCTIONS_FILE}, because the note has been true for a while`,
      ).length,
    ).toBeGreaterThan(0);
  });

  test('a business service literally named "Internal review" (real false positive found in Modules)', () => {
    const diff = added(
      "packages/mod-scheduling/src/index.test.ts",
      '        name: "Internal review",',
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });
});

describe("commit message subject attribution across multiple pushed commits", () => {
  // Regression: git log --format=%B%x00, invoked once per commit and
  // appended, leaves every message but the first with a leading blank line
  // (git appends its own trailing newline after each invocation's output).
  // Un-trimmed, that reported every violation after the first against a
  // blank "" subject instead of the real one — found by running this guard
  // over Pro's actual history.
  test("the second of two concatenated commit messages still reports its own subject", () => {
    const first = "feat(pro-accounting): payables arrive\n";
    const second =
      "\ndocs(pro-accounting): two comments stop describing a boundary that closed\n\n" +
      "not since Group D and Group C respectively landed.\n";
    const violations = scanCommitMessages([first, second]);
    expect(
      violations.some((v) => v.where.includes("two comments stop describing")),
    ).toBe(true);
    expect(violations.some((v) => v.where === 'commit ""')).toBe(false);
  });
});

describe("path exclusions", () => {
  test("this project's own local instructions file may say a packet number without tripping the guard", () => {
    const diff = added(
      INSTRUCTIONS_FILE,
      "3. `docs/plan/Packet-03-Control-Plane.md` — license server.",
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });

  test("a skills file beside it may reference a packet number without tripping the guard", () => {
    const diff = added(
      `.${VENDOR}/skills/sentrello-module/SKILL.md`,
      "Packet 02 §4.2 shows the canonical shape — replicate it per resource.",
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });

  test("the same line in a shipped file (not excluded) still refuses", () => {
    const diff = added(
      "apps/server/src/module-gates.ts",
      "Packet 02 §4.2 shows the canonical shape — replicate it per resource.",
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("isExcludedPath matches the documented set", () => {
    expect(isExcludedPath(INSTRUCTIONS_FILE)).toBe(true);
    expect(isExcludedPath(`.${VENDOR}/skills/foo.md`)).toBe(true);
    expect(isExcludedPath(`${SKILL_OUTPUT_DIR}/plans/notes.md`)).toBe(true);
    expect(isExcludedPath("docs/plan/00-START-HERE.md")).toBe(true);
    expect(isExcludedPath("bun.lock")).toBe(true);
    expect(isExcludedPath("apps/server/src/index.ts")).toBe(false);
  });

  // The guard's own implementation and its test file necessarily spell out
  // every string the guard looks for — that's what makes the test file a
  // test. Both halves matter here: the guard must exempt exactly those two
  // files, and must NOT exempt a file that merely looks like them by name,
  // or naming a file after the guard becomes a way to smuggle a real trace
  // past it.
  test("the guard's own two files are exempt by exact path", () => {
    expect(isExcludedPath("scripts/trace-guard.ts")).toBe(true);
    expect(isExcludedPath("scripts/trace-guard.test.ts")).toBe(true);
  });

  test("a similarly-named file is NOT exempt", () => {
    expect(isExcludedPath("scripts/trace-guard-helper.ts")).toBe(false);
    expect(isExcludedPath("src/trace-guard-notes.ts")).toBe(false);
    expect(isExcludedPath("scripts/trace-guard.ts.bak")).toBe(false);
    expect(isExcludedPath("other/scripts/trace-guard.ts")).toBe(false);
  });

  test("an added line inside the guard's own files does not trip the guard", () => {
    const diff = added(
      "scripts/trace-guard.ts",
      `const VENDOR = "${VENDOR}"; // vendor name, spelled out on purpose`,
    );
    expect(scanAddedLines(diff)).toEqual([]);
  });

  test("the same line in a look-alike file name still refuses", () => {
    const diff = added(
      "scripts/trace-guard-helper.ts",
      `const VENDOR = "${VENDOR}"; // vendor name, spelled out on purpose`,
    );
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });
});

/*
 * Adding one of these files at all is the leak.
 *
 * The exclusions above skip *line scanning* for the local instructions file,
 * the skills directory and the unpublished plan documents — correctly, because
 * flagging every line of a file that exists to contain those words is how a
 * guard gets switched off. What the exclusion assumed, in as many words, was a
 * "separate rule that keeps those files out of a repository's tracked tree in
 * the first place". There was no such rule: only a local `.git/info/exclude`,
 * which a fresh clone does not carry. So the guard skipped by name exactly the
 * paths that must never appear, and this repository has been recreated three
 * times over that.
 *
 * A new file at one of those paths is now refused. A later edit to one is not:
 * no repository has a tracked copy today, and if one ever gains one on purpose,
 * the commit that added it is the one to catch.
 */
describe("refuses a tooling path being added", () => {
  test("the local instructions file", () => {
    const diff = newFile(INSTRUCTIONS_FILE, "# instructions");
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("a skills file beside it", () => {
    const diff = newFile(`.${VENDOR}/skills/sentrello-module/SKILL.md`, "---");
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("another assistant's instructions file", () => {
    expect(
      scanAddedLines(newFile("AGENTS.md", "# agents")).length,
    ).toBeGreaterThan(0);
    expect(
      scanAddedLines(newFile("GEMINI.md", "# gemini")).length,
    ).toBeGreaterThan(0);
  });

  test("the skill output directory, with or without its dot", () => {
    const dotted = newFile(`${SKILL_OUTPUT_DIR}/plans/notes.md`, "a plan");
    expect(scanAddedLines(dotted).length).toBeGreaterThan(0);
    const bare = newFile(
      `${SKILL_OUTPUT_DIR.replace(/^\./, "")}/plans/notes.md`,
      "a plan",
    );
    expect(scanAddedLines(bare).length).toBeGreaterThan(0);
  });

  test("an unpublished plan document", () => {
    const diff = newFile("docs/plan/00-START-HERE.md", "# start here");
    expect(scanAddedLines(diff).length).toBeGreaterThan(0);
  });

  test("the path is what is reported, so the message says which file", () => {
    const [violation] = scanAddedLines(newFile(INSTRUCTIONS_FILE, "# x"));
    expect(violation?.rule).toBe("tooling path");
    expect(violation?.where).toContain(INSTRUCTIONS_FILE);
  });

  // The other half, and the one that keeps this rule narrow: an ordinary new
  // file is still an ordinary new file, and a lock file is not tooling.
  test("an ordinary new file is not refused for its path", () => {
    expect(
      scanAddedLines(newFile("apps/server/src/health.ts", "export {};")),
    ).toEqual([]);
    expect(scanAddedLines(newFile("bun.lock", "lockfile"))).toEqual([]);
    expect(scanAddedLines(newFile("docs/site/intro.md", "# intro"))).toEqual(
      [],
    );
    expect(scanAddedLines(newFile("src/plan.tsx", "export {};"))).toEqual([]);
  });

  test("editing an already-tracked copy is not refused", () => {
    expect(scanAddedLines(added(INSTRUCTIONS_FILE, "one more line"))).toEqual(
      [],
    );
  });
});

describe("only added lines are scanned, not removed or context lines", () => {
  test("a removed line carrying a trailer is not flagged", () => {
    const diff = [
      "diff --git a/notes.md b/notes.md",
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -1,2 +1,1 @@",
      `-Co-Authored-By: ${cap(VENDOR)} Opus 5 <noreply@${MAKER}.com>`,
      "+cleaned up",
      "",
    ].join("\n");
    expect(scanAddedLines(diff)).toEqual([]);
  });
});

/*
 * The hole that let a trace reach the public repository on 2026-09-16.
 *
 * This rule used to exempt the vendor name followed by `.md`, so that a
 * comment naming the project's own local instructions file did not read as a
 * vendor mention. A comment saying "see <that file>'s build order" was then
 * committed, pushed, and only noticed because a sibling repository ran a
 * stricter check of its own.
 *
 * Naming that file is itself a trace: it tells a reader such a file exists.
 * The files that genuinely must contain the string are exempt by path, not by
 * pattern — which is narrower, and which a comment in an unrelated source file
 * cannot satisfy.
 */
test("naming the instructions file in ordinary source is refused", () => {
  const leaked = `* US sales tax alone — the first market, see ${cap(VENDOR)}.md's build order`;

  expect(findViolations(leaked).length).toBeGreaterThan(0);
  // And it is refused in the file where it actually happened, which is not
  // exempt by any path rule.
  expect(isExcludedPath("packages/db/src/tax-regimes.ts")).toBe(false);
});

test("the instructions file itself is still exempt, by path", () => {
  // The exemption that remains is by path and stays: an already-tracked copy
  // of the instructions file contains these words because that is what it is.
  expect(isExcludedPath(`${cap(VENDOR)}.md`)).toBe(true);
  expect(isExcludedPath("scripts/trace-guard.ts")).toBe(true);
});

/**
 * The third scope: a reference product, named.
 *
 * Every name here is invented. A test for a guard whose whole point is that
 * the list never touches this repository cannot be a test that writes the
 * list into this repository, so it makes its own on a temporary path and
 * checks the mechanism rather than the contents.
 */
describe("refuses a named reference product", () => {
  const listPath = join(
    mkdtempSync(join(tmpdir(), "trace-guard-")),
    "reference-names.txt",
  );
  writeFileSync(
    listPath,
    "# invented, every one\nQuellstone\nMarrowbight\nfen\n=Ninety\n",
  );

  test("a name on the list is refused wherever it appears", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    const found = findViolations("modelled on Quellstone's deal pipeline");
    expect(found).toHaveLength(1);
    expect(found[0]?.rule).toContain("a reference product");
  });

  test("and the refusal does not print the name it found", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    const [found] = findViolations("the way MARROWBIGHT does it");
    expect(found?.where).not.toContain("MARROWBIGHT");
    expect(found?.where).not.toContain("arrowbight");
  });

  test("a short entry is guarded like any other", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    // Three characters, and it counts. An earlier version skipped anything
    // under four on the theory that a short name matches inside ordinary
    // words — the word boundary already prevents that, and the rule quietly
    // excluded a real three-letter reference.
    expect(findViolations("modelled on fen")).toHaveLength(1);
    expect(findViolations("fenland, fennel and defend are ordinary")).toEqual(
      [],
    );
  });

  /**
   * One name on the real list is also an ordinary English word, which is
   * why the second entry form exists. Matched loosely it fired on
   * forty-seven commit messages that count things in words.
   */
  test("an =entry matches the product and not the English", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    expect(findViolations("the way Ninety lays out a record")).toHaveLength(1);
    // After a comma is still inside the sentence.
    expect(findViolations("compared with, Ninety is tidier")).toHaveLength(1);
    // Hyphenated onto a lowercase word, it is a number and nothing else.
    expect(findViolations("Ninety-seven files lost their filters")).toEqual([]);
    expect(findViolations("ninety-seven files lost their filters")).toEqual([]);
    // And the lowercase word on its own is not the product.
    expect(findViolations("ninety of them, give or take")).toEqual([]);
  });

  /**
   * Case alone was not enough, and a push of a whole history is what found
   * it. English capitalises that word too — starting a sentence, a comment,
   * a heading, a table cell — and each of those read as the product. The
   * rule that holds is positional: a product gets named in the middle of a
   * sentence, and a quantity capitalised because something started does not.
   */
  test("a capital at the start of something is a number, not the product", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    for (const english of [
      "Ninety of twelve hundred, said in words",
      "  // Ninety of twelve hundred, said in words",
      "## Ninety-four buttons called \u00d7",
      "| Ninety issue types | **gap** |",
      "* Ninety minutes rather than five",
    ]) {
      expect(findViolations(english), english).toEqual([]);
    }
  });

  /**
   * The two files that publish a comparison by name, with attribution.
   *
   * Exempt by exact path, and only those two. A file named like one of them,
   * or one sitting somewhere else, is an ordinary file and is scanned — which
   * is what stops this exemption from growing quietly into a hole.
   */
  test("a published comparison names vendors and is not a leak", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = listPath;
    const diff = [
      "+++ b/src/config/competitors.ts",
      "+  { name: 'Quellstone', source: 'https://quellstone.test/pricing' },",
      "+++ b/src/components/pricing/CutCosts.astro",
      "+ * Several vendors publish one term only — Quellstone and another",
    ].join("\n");
    expect(scanAddedLines(diff)).toEqual([]);

    // The same line anywhere else is exactly what this guard is for.
    const elsewhere = [
      "+++ b/src/config/competitors-notes.ts",
      "+  { name: 'Quellstone' },",
    ].join("\n");
    expect(scanAddedLines(elsewhere)).toHaveLength(1);
  });

  test("with no list configured the check is silent", () => {
    process.env.SENTRELLO_REFERENCE_NAMES = undefined;
    delete process.env.SENTRELLO_REFERENCE_NAMES;
    expect(findViolations("modelled on Quellstone's deal pipeline")).toEqual(
      [],
    );
  });
});
