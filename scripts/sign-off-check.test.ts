import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The sign-off job in ci.yml, run for real against a scratch repository.
 *
 * Its subjects and author names are a contributor's text, printed by a step
 * whose output the runner reads for workflow commands. And the skip for
 * Dependabot has to rest on who opened the pull request and on the bot's own
 * address, not on an author name anyone can type, and never on the pull
 * request alone: a person can push onto Dependabot's branch.
 */
const workflow = Bun.YAML.parse(
  await Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml")).text(),
) as {
  jobs: Record<string, { if?: string; steps: { run?: string }[] }>;
};
const job = workflow.jobs["sign-off"];
const script = job?.steps.find((s) => s.run)?.run ?? "";

const DEPENDABOT = "49699333+dependabot[bot]@users.noreply.github.com";

/*
 * Without the GIT_* variables a hook sets: run from pre-commit, they point
 * every git command here at the real repository's index.
 */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
);

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

/** One unsigned commit on top of a base, then the step over it. */
function check(
  author: { name: string; email: string },
  subject: string,
  openedBy: string,
) {
  const dir = mkdtempSync(join(tmpdir(), "sign-off-"));
  try {
    const commit = (name: string, email: string, message: string) =>
      git(
        dir,
        "-c",
        `user.name=${name}`,
        "-c",
        `user.email=${email}`,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        message,
      );
    git(dir, "init", "-q");
    commit("a", "a@x", "base");
    const base = git(dir, "rev-parse", "HEAD");
    commit(author.name, author.email, subject);
    const r = Bun.spawnSync(["bash", "-c", script], {
      cwd: dir,
      env: {
        ...env,
        BASE: base,
        HEAD: git(dir, "rev-parse", "HEAD"),
        OPENED_BY: openedBy,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the job runs on every pull request, Dependabot's included", () => {
  expect(job?.if).toBe("github.event_name == 'pull_request'");
});

test("only Dependabot's own commit, on its own pull request, is skipped", () => {
  const bot = { name: "dependabot[bot]", email: DEPENDABOT };
  expect(check(bot, "bump x", "dependabot[bot]").code).toBe(0);
  // A person pushing onto Dependabot's branch still signs off.
  expect(
    check({ name: "someone", email: "someone@x" }, "tweak", "dependabot[bot]")
      .code,
  ).toBe(1);
  // The name and address alone are anyone's to type.
  expect(check(bot, "bump x", "someone").code).toBe(1);
});

test("a commit's subject can't issue a workflow command", () => {
  const r = check(
    { name: "dependabot[bot]", email: "d@x" },
    "::warning::forged",
    "someone",
  );
  expect(r.code).toBe(1);
  expect(r.out).toContain("::warning::forged");
  // Every line the contributor wrote sits inside a stop-commands block.
  const lines = r.out.split("\n");
  const stop = lines.findIndex((l) => l.startsWith("::stop-commands::"));
  const token = lines[stop]?.slice("::stop-commands::".length);
  const resume = lines.indexOf(`::${token}::`);
  expect(token).toMatch(/^[0-9a-f]{32}$/);
  const forged = lines.findIndex((l) => l.includes("forged"));
  expect(forged).toBeGreaterThan(stop);
  expect(forged).toBeLessThan(resume);
  for (const l of lines.slice(stop + 1, resume)) {
    expect(l.startsWith("::")).toBe(false);
  }
});
