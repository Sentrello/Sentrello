import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The sign-off job in ci.yml, run for real against a scratch repository.
 *
 * Its subjects and author names are a contributor's text, printed by a step
 * whose output the runner reads for workflow commands; and the skip for
 * Dependabot has to rest on who opened the pull request, not on a commit
 * author name anyone can type.
 */
const workflow = Bun.YAML.parse(
  await Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml")).text(),
) as {
  jobs: Record<string, { if?: string; steps: { run?: string }[] }>;
};
const job = workflow.jobs["sign-off"];
const script = job?.steps.find((s) => s.run)?.run ?? "";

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

test("dependabot is skipped by the pull request's login, not a commit's name", () => {
  expect(job?.if).toContain(
    "github.event.pull_request.user.login != 'dependabot[bot]'",
  );
  expect(script).not.toContain("dependabot");
});

test("a commit's subject can't issue a workflow command", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-off-"));
  try {
    git(dir, "init", "-q");
    git(
      dir,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@x",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    const base = git(dir, "rev-parse", "HEAD");
    git(
      dir,
      "-c",
      "user.name=dependabot[bot]",
      "-c",
      "user.email=d@x",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "::warning::forged",
    );
    const r = Bun.spawnSync(["bash", "-c", script], {
      cwd: dir,
      env: { ...env, BASE: base, HEAD: git(dir, "rev-parse", "HEAD") },
    });
    const out = r.stdout.toString();
    // Unsigned, so it fails, whatever the author called themselves.
    expect(r.exitCode).toBe(1);
    expect(out).toContain("::warning::forged");
    // Every line the contributor wrote sits inside a stop-commands block.
    const lines = out.split("\n");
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
