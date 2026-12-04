import { expect, test } from "bun:test";
import { join } from "node:path";

/**
 * The migration script finishes, and says so.
 *
 * `runModuleMigrations` opens a Postgres pool and keeps it, which is right for
 * a server and wrong for a script — an open pool keeps the process alive, so
 * this printed its last line and sat there. At a terminal that reads as a hang;
 * to anything that spawns it and waits, it reads as a failure at whatever the
 * timeout is.
 *
 * It happened twice, from two copies of the same file in two repositories:
 * one was fixed on 28 September 2026 and the other went on hanging for another
 * day, because a fix that satisfies the sentence describing the bug feels
 * finished. There is one copy now, and this is what watches it.
 *
 * Deliberately a spawn rather than a grep for `process.exit`. What matters is
 * that the command ends, however it comes to end.
 */
test("bun run scripts/migrate-modules.ts ends", async () => {
  if (!process.env.DATABASE_URL) {
    console.log("  no DATABASE_URL — the script was not run");
    return;
  }

  const proc = Bun.spawn(["bun", "run", "scripts/migrate-modules.ts"], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });

  /*
   * Killed rather than waited on for ever. A test that hangs with the script is
   * a test that reports the suite as slow instead of reporting this as broken,
   * and the whole point here is a process that does not end.
   */
  const ended = await Promise.race([
    proc.exited,
    Bun.sleep(60_000).then(() => "timed out" as const),
  ]);
  const out = await new Response(proc.stdout).text();
  if (ended === "timed out") proc.kill();

  expect(`exit ${ended}\n${out}`).toStartWith("exit 0");
  // And it did the work on the way, rather than exiting early on an error.
  expect(out).toContain("migrated");
}, 90_000);
