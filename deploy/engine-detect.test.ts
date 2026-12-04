import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The installer and the `sentrello` command each decide which container engine
 * to drive, and they have to decide it the same way. They did not: the
 * installer learned about `podman compose` — the shim Podman ships, which finds
 * a compose provider on the host — and the management command still accepted
 * only `podman-compose`, the separate Python program.
 *
 * So an instance installed with Podman came up, served the business, and then
 * answered "no container engine found" to status, update, backup and rollback.
 * The install works and the box is unmanageable, which is the worst shape for
 * this to fail in because nothing complains until the day of an update.
 *
 * These run the real detection out of the real files against a PATH holding
 * nothing but the stubs each case is about.
 */
const root = import.meta.dir;

/** The detection block, lifted from `sentrello` and run on its own. */
const command = readFileSync(join(root, "sentrello"), "utf8");
const detect = command.slice(
  command.indexOf("detect_engine() {"),
  command.indexOf("detect_engine || die"),
);

/** A directory of executable stubs, one per name, each answering as asked. */
function bin(stubs: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "engine-"));
  for (const [name, body] of Object.entries(stubs)) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  return dir;
}

/** Real docker: `docker compose version` succeeds. */
const DOCKER = { docker: 'test "$1" = compose && exit 0; exit 1' };
/** Podman new enough to ship the shim, with a provider present. */
const SHIM = { podman: 'test "$1" = compose && exit 0; exit 1' };
/** Podman without a usable shim, plus the standalone Python program. */
const STANDALONE = {
  podman: "exit 1",
  "podman-compose": "exit 0",
};

async function chosen(
  stubs: Record<string, string>,
  env: Record<string, string> = {},
): Promise<string> {
  const dir = bin(stubs);
  const proc = Bun.spawn(
    ["/bin/bash", "-c", `${detect}\ndetect_engine && echo "$ENGINE|$COMPOSE"`],
    { env: { PATH: dir, ...env }, stdout: "pipe", stderr: "pipe" },
  );
  return (await new Response(proc.stdout).text()).trim();
}

test("podman shipping only the compose shim is a usable engine", async () => {
  // The regression. This answered "" — no engine — for every Podman install
  // whose host had the shim rather than the standalone program.
  expect(await chosen(SHIM)).toBe("podman|podman compose");
});

test("podman with the standalone program still works", async () => {
  expect(await chosen(STANDALONE)).toBe("podman|podman-compose");
});

test("docker is preferred when both are installed", async () => {
  expect(await chosen({ ...DOCKER, ...SHIM })).toBe("docker|docker compose");
});

test("SENTRELLO_ENGINE=podman overrides that preference", async () => {
  expect(
    await chosen({ ...DOCKER, ...SHIM }, { SENTRELLO_ENGINE: "podman" }),
  ).toBe("podman|podman compose");
});

test("SENTRELLO_ENGINE=docker overrides it the other way", async () => {
  expect(
    await chosen({ ...DOCKER, ...SHIM }, { SENTRELLO_ENGINE: "docker" }),
  ).toBe("docker|docker compose");
});

test("docker installed without its compose plugin is not chosen alone", async () => {
  // A docker binary that cannot compose is no use, and falling through to
  // podman beats failing on a host that has a working podman.
  const half = { docker: "exit 1" };
  expect(await chosen({ ...half, ...SHIM })).toBe("podman|podman compose");
  expect(await chosen(half)).toBe("");
});

test("a host with neither reports no engine rather than guessing one", async () => {
  expect(await chosen({})).toBe("");
});

/**
 * The two scripts are separate files and nothing but this keeps them honest.
 */
test("the installer honours SENTRELLO_ENGINE the same way", () => {
  const installer = readFileSync(join(root, "install.sh"), "utf8");
  expect(installer).toContain('"${SENTRELLO_ENGINE:-}" != "podman"');
  expect(installer).toContain("podman compose version");
});

/**
 * Rootless Podman numbers users differently from Docker: the host user is root
 * inside the namespace, and container uid 1000 is an unrelated subordinate uid.
 * So the app ran as a user owning none of its own directories, and failed to
 * write to its own data directory — which reads like a permissions mistake on
 * the host, where permissions were correct.
 *
 * keep-id maps the installing user to the same uid inside. It is a Podman
 * setting and Docker rejects it, so it has to be conditional, which is exactly
 * the kind of thing that gets made unconditional by a later edit.
 */
test("the user namespace is mapped for rootless podman, and only there", () => {
  const installer = readFileSync(join(root, "install.sh"), "utf8");
  const guard = installer.match(
    /USERNS=""\s*\nif \[ "\$ENGINE" = podman \] && \[ "\$\(id -u\)" -ne 0 \]; then\n\s*USERNS='([^']*)'/,
  );
  expect(guard).not.toBeNull();
  expect(guard?.[1]).toContain("keep-id");
  // Emitted through the variable, never written into the compose file directly.
  expect(installer).not.toMatch(/^\s*userns_mode:/m);
});

/**
 * `podman compose` hands the file to a provider that opens a Docker API
 * socket. Podman serves one from a unit that ships installed and not started,
 * so a clean rootless host dies on `up` naming Docker and a daemon it does not
 * have. And without lingering the whole user manager — socket, containers,
 * everything — is torn down at logout, which is silent until it happens.
 */
test("the installer starts the podman socket and enables lingering", () => {
  const installer = readFileSync(join(root, "install.sh"), "utf8");
  expect(installer).toContain("systemctl --user enable --now podman.socket");
  expect(installer).toContain("loginctl enable-linger");
});

/**
 * A machine can hold more than one instance — production and a demo beside it
 * is the ordinary case. Every command that dumps, wipes or restores has to name
 * the database the instance was actually given, not the default. Assuming it means backup
 * dumps a database that is not there, and restore empties one that is.
 */
test("nothing hardcodes the database name", () => {
  for (const file of ["install.sh", "sentrello"]) {
    const text = readFileSync(join(root, file), "utf8");
    const hardcoded = text
      .split("\n")
      .map((line, i) => [i + 1, line] as const)
      .filter(
        ([, l]) =>
          /-d sentrello\b/.test(l) ||
          /pg_dump [^|]*\bsentrello sentrello\b/.test(l),
      );
    expect({ file, hardcoded }).toEqual({ file, hardcoded: [] });
  }
});

/**
 * An instance installed with Podman has to be managed with Podman. The
 * management command re-guessed the engine on every run, and on a host with
 * both installed the guess is Docker — so it looked for the instance's
 * containers with the wrong tool, found none, and refused to update with
 * "service postgres is not running" on a database that was running fine.
 *
 * The engine is recorded at install time and read back before detection. That
 * only works if the env files are sourced first, which is an ordering nothing
 * else would notice being wrong.
 */
test("the recorded engine is read before the engine is chosen", () => {
  const command = readFileSync(join(root, "sentrello"), "utf8");
  const sourcesEnv = command.indexOf('set -a; . "$ENV_FILE"; set +a');
  const sourcesComposeEnv = command.indexOf("set -a; . ./.env; set +a");
  const detects = command.indexOf("detect_engine() {");
  expect(sourcesEnv).toBeGreaterThan(-1);
  expect(sourcesComposeEnv).toBeGreaterThan(-1);
  expect(detects).toBeGreaterThan(sourcesEnv);
  expect(detects).toBeGreaterThan(sourcesComposeEnv);
});

test("the installer records the engine it used", () => {
  const installer = readFileSync(join(root, "install.sh"), "utf8");
  // Written one variable at a time rather than as a whole file, because a
  // second run has to leave alone what `sentrello update` records beside it.
  // deploy/install.test.sh runs the script and reads the value back; this
  // is the cheap check that the line has not simply gone.
  expect(installer).toContain(
    'put_var "$COMPOSE_ENV" SENTRELLO_ENGINE "${ENGINE}"',
  );
});
