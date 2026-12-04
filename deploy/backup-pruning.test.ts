import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What the installer keeps, and what it throws away.
 *
 * The published page says `update`, `rollback` and `restore` each take a
 * backup and only the last three of each are kept. Two of those pruned and
 * one did not — `restore`, the command run most often and by somebody already
 * having a bad day — and every prune deleted the database dump while leaving
 * the attachment archive beside it, so a machine holding photographed
 * delivery notes filled up with the half nobody was counting.
 *
 * Run against the real function rather than a copy of it: the text is lifted
 * out of the installer and evaluated, so a change to the script is a change
 * to what this tests.
 */
const installer = join(import.meta.dir, "sentrello");

/** Every file left in a directory after the function has run over it. */
async function pruneIn(files: string[], label: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "sentrello-backups-"));
  const backups = join(dir, "backups");
  Bun.spawnSync(["mkdir", "-p", backups]);

  // One second apart, oldest first, because the prune sorts by modification
  // time and a directory written in a single tick has no order at all.
  let when = Date.now() - files.length * 1000;
  for (const name of files) {
    const path = join(backups, name);
    writeFileSync(path, "x");
    Bun.spawnSync(["touch", "-t", stamp(when), path]);
    when += 1000;
  }

  const script = `
    set -e
    cd ${JSON.stringify(dir)}
    eval "$(sed -n '/^prune_backups()/,/^}$/p' ${JSON.stringify(installer)})"
    prune_backups ${JSON.stringify(label)}
  `;
  const out = Bun.spawnSync(["bash", "-c", script]);
  if (out.exitCode !== 0) {
    throw new Error(`prune failed: ${out.stderr.toString()}`);
  }
  return readdirSync(backups).sort();
}

/** `touch -t` wants YYYYMMDDhhmm.ss, which is nobody's idea of a date. */
function stamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}` +
    `${two(d.getHours())}${two(d.getMinutes())}.${two(d.getSeconds())}`
  );
}

test("the newest three survive and the rest go, attachments included", async () => {
  const left = await pruneIn(
    [
      "sentrello-pre-update-20260101-000000.sql.gz",
      "sentrello-pre-update-20260101-000000-files.tar.gz",
      "sentrello-pre-update-20260101-000000-storage.tar.gz",
      "sentrello-pre-update-20260102-000000.sql.gz",
      "sentrello-pre-update-20260102-000000-files.tar.gz",
      "sentrello-pre-update-20260103-000000.sql.gz",
      "sentrello-pre-update-20260104-000000.sql.gz",
      "sentrello-pre-update-20260105-000000.sql.gz",
      "sentrello-pre-update-20260105-000000-files.tar.gz",
    ],
    "pre-update",
  );

  // The oldest two pairs are gone, dumps and attachment archives together —
  // and the archive of Storage kept outside data/, which is the largest of all.
  expect(left).toEqual([
    "sentrello-pre-update-20260103-000000.sql.gz",
    "sentrello-pre-update-20260104-000000.sql.gz",
    "sentrello-pre-update-20260105-000000-files.tar.gz",
    "sentrello-pre-update-20260105-000000.sql.gz",
  ]);
});

test("a backup somebody took deliberately is never touched", async () => {
  const left = await pruneIn(
    [
      "sentrello-20260101-000000.sql.gz",
      "sentrello-20260102-000000.sql.gz",
      "sentrello-20260103-000000.sql.gz",
      "sentrello-20260104-000000.sql.gz",
      "sentrello-pre-restore-20260105-000000.sql.gz",
    ],
    "pre-restore",
  );

  // Four of theirs, and the one automatic copy that is inside the three.
  expect(left).toHaveLength(5);
});

test("all three automatic backups are pruned, not two of them", async () => {
  const script = await Bun.file(installer).text();

  /*
   * `restore` kept every copy it ever made. It is the command somebody runs
   * after a bad day, so its copies were the most numerous and the least
   * looked at.
   */
  for (const label of ["pre-update", "pre-rollback", "pre-restore"]) {
    expect(script).toContain(`make_backup ${label}`);
    expect(script).toContain(`prune_backups ${label}`);
  }

  // And once, in one place. It was written out twice, which is how the third
  // caller came to be written out zero times.
  expect([...script.matchAll(/^prune_backups\(\) \{$/gm)]).toHaveLength(1);
});
