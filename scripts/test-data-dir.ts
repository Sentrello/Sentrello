/**
 * Where the suite's uploaded files go, and the guarantee they go away.
 *
 * Two test files each named a directory under `/tmp` and neither removed it,
 * so every run left receipts, pictures and form uploads behind — 350 of them
 * by 13 October. Removing it per file was not enough either: the suite is one
 * process with one `process.env`, so a later file wrote into a directory an
 * earlier file had already cleared, and `exit` never fires under `bun test`.
 *
 * So one directory per run, set before any file loads, removed after the last
 * test and on an interrupt.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "sentrello-test-"));
process.env.SENTRELLO_DATA_DIR = dir;

const remove = () => rmSync(dir, { recursive: true, force: true });
afterAll(remove);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    remove();
    process.exit(130);
  });
}
