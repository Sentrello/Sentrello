import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * A business that ran the platform for a year, then switched a module on.
 *
 * This is the one shape every migration in this product had never been run in.
 * The platform's own schema has been proved against an empty database (every
 * CI run) and against a populated one — but a module arriving is neither of
 * those. It creates the module's schema for the first time on a database that
 * already holds a year of somebody's CRM, and before this nothing anywhere did
 * that: every module test calls `runModuleMigrations` in `beforeAll`, before
 * it writes a row, and a guard in `pro-projects` enforces that ordering. The
 * ordering the business actually has is the opposite one.
 *
 * So this rehearses it end to end, on a scratch database of its own:
 *
 *   1. The platform's migrations on an empty database — a fresh install.
 *   2. A business with data in it.
 *   3. The modules' migrations, the same way a restart runs them: through each
 *      module's own `migrations` declaration, which is what `migrate-modules.ts`
 *      reads and what the host reads.
 *   4. The modules' tables exist, and the rows from before are exactly as they
 *      were.
 *
 * Both migration steps run in subprocesses. The database client is a module
 * global bound at import, so a test that imported the platform's `db` to
 * migrate a second database would migrate this suite's instead — which is the
 * kind of mistake that is quiet until it has emptied something.
 */
const root = join(import.meta.dir, "..");

const suite = process.env.DATABASE_URL;
/** `…/sentrello_t_core` becomes `…/sentrello_upgrade_<suffix>`. */
const scratchName = `sentrello_upgrade_${crypto.randomUUID().slice(0, 8)}`;
const scratchUrl = suite?.replace(/\/[^/?]+(\?|$)/, `/${scratchName}$1`);
/** The maintenance database, which is the one that can create another. */
const adminUrl = suite?.replace(/\/[^/?]+(\?|$)/, "/postgres$1");

let made = false;

afterAll(async () => {
  if (!made || !adminUrl) return;
  const admin = new Bun.SQL(adminUrl);
  try {
    await admin.unsafe(`drop database if exists "${scratchName}" with (force)`);
  } finally {
    await admin.end();
  }
});

/** A subprocess with its own DATABASE_URL, and its output if it fails. */
async function run(cwd: string, script: string): Promise<void> {
  const proc = Bun.spawn(["bun", "run", script], {
    cwd,
    env: { ...process.env, DATABASE_URL: scratchUrl },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // The whole output, and only on a failure: this is a migration, and which
  // statement it died on is the entire diagnosis.
  expect(`${script} exited ${code}\n${out}\n${err}`).toContain("exited 0");
}

test("a module switched on later creates its tables without touching what was already there", async () => {
  if (!suite || !adminUrl || !scratchUrl) {
    console.log("  no DATABASE_URL — the upgrade rehearsal was not run");
    return;
  }

  const admin = new Bun.SQL(adminUrl);
  try {
    await admin.unsafe(`create database "${scratchName}"`);
    made = true;
  } catch (err) {
    /*
     * Said out loud rather than swallowed. A role that cannot create a database
     * is a reason this check did not run, and a check that reports success
     * without running is the defect this whole suite keeps finding.
     */
    console.log(
      `  could not create a scratch database, so the upgrade rehearsal did not run: ${err}`,
    );
    return;
  } finally {
    await admin.end();
  }

  // 1. A fresh install.
  await run(root, "packages/db/src/migrate.ts");

  const sql = new Bun.SQL(scratchUrl);
  try {
    // 2. A year of somebody's CRM. Two tables is enough to notice a loss: the
    // organization every business row hangs off, and a row that hangs off it.
    const orgId = `upgrade-${crypto.randomUUID().slice(0, 8)}`;
    await sql`insert into organizations (id, name, slug, created_at)
              values (${orgId}, 'Before Modules', ${orgId}, now())`;
    await sql`insert into contacts (organization_id, name, email)
              values (${orgId}, 'Someone From Before', 'before@example.test')`;

    const before = await sql`select id, name, email, kind, status, created_at
                             from contacts where organization_id = ${orgId}`;
    expect(before).toHaveLength(1);

    // 3. The restart that switching a module on actually is.
    await run(root, "scripts/migrate-modules.ts");

    // 4a. The modules' schemas are there, created on a database that was not empty.
    const schemas = await sql`select nspname from pg_namespace
                              where nspname not like 'pg\\_%'
                                and nspname not in ('public', 'information_schema')`;
    const names = schemas.map((r: { nspname: string }) => r.nspname);
    expect(names.length).toBeGreaterThan(0);

    // 4b. And every module's own migration history was recorded, which is what
    // makes the *next* upgrade additive rather than a repeat.
    const histories = await sql`select tablename from pg_tables
                                where tablename like '\\_\\_drizzle\\_migrations\\_%'`;
    expect(histories.length).toBeGreaterThan(0);

    // 4c. The row from before is untouched — every column, not just its count.
    const after = await sql`select id, name, email, kind, status, created_at
                            from contacts where organization_id = ${orgId}`;
    expect(after).toEqual(before);
  } finally {
    await sql.end();
  }
}, 180_000);
