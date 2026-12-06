import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What the installer, the `sentrello` command and the image promise each other
 * and the published documentation.
 *
 * The shell suites beside this file run the scripts. These read them, for the
 * contracts a run cannot see: a path the command names inside the image, a
 * command the manual must list, a number the backup page quotes.
 */
const here = import.meta.dir;
const repo = join(here, "..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");

const installer = read("deploy/install.sh");
const cli = read("deploy/sentrello");
const agent = read("deploy/update-agent.sh");
const dockerfile = read("deploy/Dockerfile");

/**
 * The management script is written once, by install.sh, and never again — so
 * every fix made to it reached new installs only. An instance installed before
 * a fix kept the broken copy for as long as it lived, invisibly: the app
 * updated, the version went up, and `sentrello update` stayed whatever it was
 * on the day the machine was built.
 *
 * `update` refreshes it now. These are the three properties that make that
 * safe rather than a way to leave a host with no working command at all.
 */
test("update refreshes the management script", () => {
  const update = cli.slice(
    cli.indexOf("  update)"),
    cli.indexOf("  rollback)"),
  );
  expect(update).toContain('refresh_cli "$TARGET"');
});

test("the new script is moved into place, never written over the running one", () => {
  // bash reads a script as it executes it, so overwriting this file while it
  // runs corrupts the rest of the run. A rename leaves the running process
  // its own inode to finish from.
  const fn = cli.slice(cli.indexOf("refresh_cli() {"));
  expect(fn).toMatch(/mv "\$new" "\$target"/);
  expect(fn).not.toMatch(/-o "\$target"/);
});

test("a download that did not parse is thrown away rather than installed", () => {
  const fn = cli.slice(cli.indexOf("refresh_cli() {"));
  expect(fn).toContain('bash -n "$new"');
  // And sudo never waits for a password: the update agent runs this unattended.
  expect(fn).toContain("sudo -n");
});

/**
 * Three scripts ask where releases are, and the app asks too. They have to
 * agree, or the Settings screen offers an update the command cannot find.
 */
test("everything asks the same repository for releases", () => {
  const app = read("packages/modules-free/settings/src/updates.ts");
  const api =
    "https://api.github.com/repos/Sentrello/Sentrello/releases/latest";
  expect(app).toContain(api);
  expect(installer).toContain(api);
  expect(cli).toContain(api);
  for (const script of [installer, cli]) {
    expect(script).toContain("https://github.com/Sentrello/Sentrello/releases");
  }
});

/**
 * The installer runs alone under `curl | bash`, so it carries its own copy of
 * the release check `sentrello update` makes. A fix made to one copy and not
 * the other is a release one of them accepts and the other refuses.
 */
test("the installer and the command check a release the same way", () => {
  const fns = [
    "fetch_release_file",
    "fetch_release_sums",
    "matches_release_sum",
  ];
  const body = (script: string, name: string) => {
    const start = script.indexOf(`\n${name}() {\n`);
    expect({ name, found: start >= 0 }).toEqual({ name, found: true });
    return script.slice(start, script.indexOf("\n}\n", start) + 3);
  };
  for (const name of fns) {
    expect(body(installer, name)).toBe(body(cli, name));
  }
  for (const line of [/^RELEASE_SIGNER=.*$/m, /^RELEASE_ISSUER=.*$/m]) {
    expect(installer.match(line)?.[0]).toBe(cli.match(line)?.[0]);
  }
});

/**
 * Nothing is sold any more, so nothing is unlocked, fetched per module or
 * reported. A leftover call to a host that no longer exists is a timeout on
 * every install; a leftover question is one nobody can answer.
 */
test("no script asks for a licence or reaches a host that is gone", () => {
  for (const [name, text] of [
    ["install.sh", installer],
    ["sentrello", cli],
    ["update-agent.sh", agent],
  ] as const) {
    const found = [
      /licen[cs]e/i,
      /telemetry/i,
      "get.sentrello.com",
      "api/distribution",
      "sync-requested",
    ].filter((pattern) =>
      typeof pattern === "string" ? text.includes(pattern) : pattern.test(text),
    );
    expect({ name, found }).toEqual({ name, found: [] });
  }
});

/**
 * Every command the CLI answers to is a command the getting-started page names.
 *
 * A command shipped undocumented once while the product told people to run it,
 * and searching the published documentation for it returned nothing at all.
 * Taken from the dispatch rather than from a usage string, because a usage
 * string is documentation and this test exists because documentation drifts.
 */
function commands(source: string): string[] {
  const found = new Set<string>();
  for (const [, name] of source.matchAll(/^ {2}([a-z][a-z-]*)\)$/gm)) {
    found.add(name as string);
  }
  return [...found].sort();
}

test("every CLI command is named in the getting-started list", () => {
  const docs = read("docs/site/01-getting-started/install.md");
  const found = commands(cli);
  // A regex that matched nothing would pass the comparison below.
  expect(found).toContain("status");
  expect(found).toContain("update");
  expect(found.length).toBeGreaterThan(4);
  const missing = found.filter(
    (name) => !new RegExp(`sentrello ${name}\\b`).test(docs),
  );
  expect(missing).toEqual([]);
});

test("the documentation names no command the CLI dropped", () => {
  const pages = [
    "README.md",
    "docs/self-hosting.md",
    ...readdirSync(join(repo, "docs/site/01-getting-started")).map(
      (f) => `docs/site/01-getting-started/${f}`,
    ),
    ...readdirSync(join(repo, "docs/site/06-running")).map(
      (f) => `docs/site/06-running/${f}`,
    ),
  ].filter((p) => p.endsWith(".md"));
  const stale = pages.filter((p) =>
    /sentrello (activate|add)\b|get\.sentrello\.com/.test(read(p)),
  );
  expect(stale).toEqual([]);
});

/**
 * What the backup page promises the installer sets up: a nightly timer, and
 * fourteen kept. Both were once in the docs before they were in a release, so
 * the live installer set up no schedule while the page promised one.
 */
test("the nightly backup the docs promise is the one the installer writes", () => {
  const doc = read("docs/site/06-running/backups.md");
  // Only checked when the page makes the claim. Withdrawing it is a decision
  // somebody can take; making it without the code is not.
  if (!/sentrello-backup\.timer/.test(doc)) return;

  expect(installer).toContain('BACKUP_UNIT="sentrello-backup${UNIT_SUFFIX}"');
  expect(installer).toContain('if [ "$SENTRELLO_HOME" != "/opt/sentrello" ]');
  expect(installer).toContain("${BACKUP_UNIT}.timer");
  expect(installer).toContain("${BACKUP_UNIT}.service");
  // The same decision written twice: read as the call, not the arithmetic.
  expect(cli).toContain("prune_backups scheduled 14");
  expect(/fourteen|14/.test(doc)).toBe(true);
});

/**
 * Every file the command runs inside the container is a file the image holds.
 *
 * These are what somebody reaches for when they cannot sign in — `unlock` and
 * `reset-password` — or when an update has to migrate. A rename that looks
 * local, or a Dockerfile that stopped copying the tree to `/srv/Sentrello`,
 * makes every one of them fail at once, at the moment it is needed.
 */
test("every /srv path the scripts name is a file in this repository", () => {
  const named = [
    ...`${installer}\n${cli}`.matchAll(/\/srv\/Sentrello\/(\S+?\.ts)\b/g),
  ].map((m) => m[1] as string);
  expect(named).toContain("packages/auth/src/reset-password.ts");
  expect(named).toContain("packages/auth/src/unlock.ts");
  expect(named).toContain("packages/db/src/migrate.ts");
  expect(named.filter((rel) => !existsSync(join(repo, rel)))).toEqual([]);

  // And the image puts this repository at that path.
  expect(dockerfile).toContain(
    "COPY --from=pruned /srv/Sentrello /srv/Sentrello",
  );
  expect(dockerfile).toMatch(
    /CMD \["bun", "run", "\/srv\/Sentrello\/apps\/server\/src\/index\.ts"\]/,
  );
  expect(existsSync(join(repo, "apps/server/src/index.ts"))).toBe(true);
});

/**
 * The image must be stamped with the version it is. The default is `unknown`,
 * right for a build from source; a release that dropped the argument would
 * tell every instance its version is "unknown" on /healthz, on the dashboard
 * and to the update check, which then can never say whether one is newer.
 */
test("the image is stamped with its version, and the build reads it back", () => {
  expect(dockerfile).toContain("ARG SENTRELLO_VERSION");
  expect(dockerfile).toContain("ENV SENTRELLO_VERSION=${SENTRELLO_VERSION}");

  const build = read("deploy/build-image.sh");
  expect(build).toContain('--file "$CONTEXT/deploy/Dockerfile"');
  expect(build).toMatch(/--build-arg "SENTRELLO_VERSION=\$VERSION"/);
  expect(build).toContain("SENTRELLO_VERSION=//p");
});

/**
 * One image, carrying every module, and the screens they draw with. Module
 * screens are built from source and committed nowhere, so an image that skips
 * `build:ui` serves modules that cannot draw a page.
 */
test("the image builds the web app and every module's screens", () => {
  expect(dockerfile).toContain("bun run build:web");
  expect(dockerfile).toContain("bun run build:ui");
  // The image the installer pulls is the one this file builds.
  expect(installer).toContain("ghcr.io/sentrello/core");
  expect(read("deploy/build-image.sh")).toContain("ghcr.io/sentrello/core");
});

/**
 * A module somebody writes outside this repository loads from the bundles
 * folder, which the licence's linking exception depends on. The image points
 * the loader at it, the entrypoint links the platform's packages into each
 * module there, and it links only packages that exist — a name that was
 * removed would be a dangling link the module then fails to import.
 */
test("a module copied into bundles/ can reach the platform", () => {
  const entrypoint = read("deploy/docker-entrypoint.sh");
  expect(dockerfile).toContain("ENV SENTRELLO_BUNDLES_DIR=/bundles");
  expect(dockerfile).toContain(
    'ENTRYPOINT ["/usr/local/bin/sentrello-entrypoint"]',
  );
  // Executable whatever mode the checkout gave the script.
  expect(dockerfile).toContain(
    "COPY --from=pruned --chmod=755 /srv/Sentrello/deploy/docker-entrypoint.sh",
  );
  expect(installer).toContain("./bundles:/bundles${MOUNT_SUFFIX}");

  const linked =
    entrypoint
      .match(/for p in ([^;]+); do/)?.[1]
      ?.trim()
      .split(/\s+/) ?? [];
  expect(linked).toContain("module-sdk");
  expect(linked.filter((p) => !existsSync(join(repo, "packages", p)))).toEqual(
    [],
  );
  expect(entrypoint).not.toMatch(/licen[cs]e|entitle/i);
});

/**
 * Every image a build starts from comes from our own registry. Docker Hub
 * limits anonymous pulls per address, and a release image once failed on
 * "toomanyrequests" for exactly that reason.
 */
test("the image is built from our own registry", () => {
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)]
    .map((m) => m[1] as string)
    // A later stage built from an earlier one.
    .filter((image) => image.includes("/") || image.includes(":"));
  expect(froms.length).toBeGreaterThan(0);
  expect(
    froms.filter((image) => !image.startsWith("ghcr.io/sentrello/")),
  ).toEqual([]);
});

/**
 * The installer from a release installs that release.
 *
 * GitHub's "latest" never points at a release candidate, so an install.sh that
 * asked for "latest" installed 1.17.15 from 2.0.0-rc.4's own release page, and
 * `releases/latest/download/install.sh` was a 404. The release workflow writes
 * the version into the copy it publishes; this runs the workflow's own lines
 * over a copy and checks what comes out.
 */
test("the release workflow stamps its version into the installer it publishes", () => {
  const workflow = read(".github/workflows/release.yml");
  const gather = workflow.slice(
    workflow.indexOf("- name: Gather the release files"),
    workflow.indexOf("- id: provenance"),
  );
  const start = gather.indexOf("cp deploy/install.sh");
  const stamp = gather.slice(start, gather.indexOf("syft ", start));
  // Stamped before the list is made, or the list would not cover it.
  expect(gather.indexOf("RELEASE_VERSION")).toBeLessThan(
    gather.indexOf("sha256sum"),
  );
  expect(stamp).toContain("RELEASE_VERSION");
  // One empty line in the repository for the stamp to find.
  expect(installer.match(/^RELEASE_VERSION=.*$/gm)).toEqual([
    'RELEASE_VERSION=""',
  ]);
  // Run where the workflow runs: a checkout with deploy/ and an empty
  // dist-release/, here a temporary one so nothing lands in the repository.
  const dir = mkdtempSync(join(tmpdir(), "stamp-"));
  mkdirSync(join(dir, "deploy"));
  mkdirSync(join(dir, "dist-release"));
  for (const f of ["install.sh", "sentrello", "update-agent.sh"]) {
    copyFileSync(join(here, f), join(dir, "deploy", f));
  }
  const run = Bun.spawnSync(
    ["bash", "-euo", "pipefail", "-c", stamp.replace(/^\s+/gm, "")],
    {
      cwd: dir,
      env: { ...process.env, VERSION: "2.0.0-rc.9" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stamped = readFileSync(join(dir, "dist-release/install.sh"), "utf8");
  rmSync(dir, { recursive: true });
  expect(run.exitCode).toBe(0);
  expect(stamped.match(/^RELEASE_VERSION=.*$/gm)).toEqual([
    'RELEASE_VERSION="2.0.0-rc.9"',
  ]);
  // Nothing else in the file changes.
  expect(
    stamped.replace('RELEASE_VERSION="2.0.0-rc.9"', 'RELEASE_VERSION=""'),
  ).toBe(installer);
});

/**
 * Every install command the documentation gives names one release, by its own
 * download address, and that release has notes. `latest/download/install.sh`
 * was the documented command while "latest" was a 1.x release with no
 * installer at all, so the first command on every page was a 404.
 */
test("every documented install command names a real release", () => {
  const pages = [
    "README.md",
    "docs/self-hosting.md",
    "deploy/README.md",
    ...readdirSync(join(repo, "docs/site"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".md"))
      .map((f) => `docs/site/${f}`),
  ];
  const commands: string[] = [];
  const versions = new Set<string>();
  for (const page of pages) {
    const text = read(page);
    for (const [line] of text.matchAll(/curl [^\n]*install\.sh/g)) {
      commands.push(`${page}: ${line}`);
    }
    for (const [, v] of text.matchAll(/^V=(\S+)$/gm)) versions.add(v as string);
  }
  // A pattern that matched nothing would pass everything below.
  expect(commands.length).toBeGreaterThan(4);
  expect(
    commands.filter((c) => !c.includes("/releases/download/v$V/install.sh")),
  ).toEqual([]);
  expect(versions.size).toBe(1);
  const [version] = [...versions];
  expect(existsSync(join(repo, `docs/releases/v${version}.md`))).toBe(true);
});
