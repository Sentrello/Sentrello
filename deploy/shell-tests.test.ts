import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The installer's own tests, run by `bun test` so CI and the commit gate run
 * them too.
 *
 * They are shell scripts because what they test is shell, and each one fakes
 * the container engine and the network, so nothing here starts a container or
 * leaves the machine. A suite that only ran when somebody remembered to type
 * `bash deploy/install.test.sh` is the shape of a check that stops running.
 */
const here = import.meta.dir;
const suites = readdirSync(here).filter((f) => f.endsWith(".test.sh"));

test("there are shell suites to run", () => {
  // An empty directory listing would pass every test below by having none.
  expect(suites.sort()).toEqual([
    "install.test.sh",
    "prune-images.test.sh",
    "sentrello.test.sh",
    "update-agent.test.sh",
  ]);
});

for (const suite of suites) {
  test(`${suite} passes`, () => {
    const run = Bun.spawnSync(["bash", join(here, suite)], {
      // Not the test database: these scripts read DATABASE_URL as an
      // instance's own setting, and the suite's would leak into every fake.
      env: { ...process.env, DATABASE_URL: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${run.stdout.toString()}${run.stderr.toString()}`;
    const failed = out.split("\n").filter((line) => line.includes("FAIL"));
    expect({ suite, exitCode: run.exitCode, failed }).toEqual({
      suite,
      exitCode: 0,
      failed: [],
    });
  }, 120_000);
}
