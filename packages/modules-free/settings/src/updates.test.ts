import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkForUpdates,
  isNewer,
  managedExternally,
  readStatus,
  rollbackTarget,
  sameRelease,
} from "./updates";

/**
 * Version comparison, which is the part of an update button that quietly gets
 * it wrong. A business told it is current while sitting a release behind has
 * no way to discover the mistake.
 */
test("a later patch is newer", () => {
  expect(isNewer("0.1.28", "0.1.27")).toBe(true);
  expect(isNewer("0.1.27", "0.1.28")).toBe(false);
});

test("ten is newer than nine, which string comparison gets backwards", () => {
  expect(isNewer("0.1.10", "0.1.9")).toBe(true);
  expect(isNewer("0.1.9", "0.1.10")).toBe(false);
  expect(isNewer("0.2.0", "0.1.99")).toBe(true);
});

test("the same version is not an update", () => {
  expect(isNewer("0.1.28", "0.1.28")).toBe(false);
});

test("a shorter version compares against the missing parts as zero", () => {
  expect(isNewer("1.0", "0.9.9")).toBe(true);
  expect(isNewer("1.0.1", "1.0")).toBe(true);
  expect(isNewer("1.0", "1.0.0")).toBe(false);
});

test("an unknown version claims nothing in either direction", () => {
  // Running from a checkout, where the image never stamped a version. Offering
  // an update from "unknown" is offering to do something nobody can predict.
  expect(isNewer("0.1.28", "unknown")).toBe(false);
  expect(isNewer("unknown", "0.1.28")).toBe(false);
});

test("a version that is not numbers claims nothing", () => {
  // A pre-release or a git sha. Better to show no update than to guess the
  // ordering of something that has none.
  expect(isNewer("0.2.0-rc1", "0.1.28")).toBe(false);
  expect(isNewer("main", "0.1.28")).toBe(false);
});

/**
 * How a real instance actually stamps itself.
 *
 * An instance reported `v0.26.7+e4e88f1` and was told it was up to date
 * while 0.27.9 was out. Neither the `v` nor the build metadata says anything
 * about which release is newer — semver requires build metadata to be ignored
 * when comparing — but the guard that exists to refuse pre-releases was
 * refusing these too, and a refusal here reads on the screen as "up to date".
 *
 * That is the exact failure the guard was written to prevent, arriving through
 * the guard itself.
 */
test("a v prefix and build metadata do not stop the comparison", () => {
  expect(isNewer("0.27.9", "v0.26.7+e4e88f1")).toBe(true);
  expect(isNewer("v0.27.9", "0.26.7")).toBe(true);
  expect(isNewer("v0.26.7+e4e88f1", "0.27.9")).toBe(false);
  // Same release, stamped two different ways, is not an update.
  expect(isNewer("0.26.7", "v0.26.7+e4e88f1")).toBe(false);
  expect(isNewer("v0.26.7+aaaaaaa", "v0.26.7+bbbbbbb")).toBe(false);
  // And a pre-release is still refused, however it is written.
  expect(isNewer("v0.28.0-rc1+abc1234", "v0.27.9")).toBe(false);
});

/**
 * A finished update clears itself.
 *
 * The agent cannot clear it — the container it would clear it for is the one it
 * just replaced — so the app compares what finished against what is running.
 */
test("a finished update stops being news once it is the running version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "0.2.1";

  await writeFile(
    join(dir, "update-status.json"),
    JSON.stringify({ state: "done", version: "0.2.1", message: "Updated." }),
  );
  expect((await readStatus()).state).toBe("idle");

  // But an update to a version that is not running did not take effect, and
  // saying nothing happened would hide exactly the failure worth seeing.
  await writeFile(
    join(dir, "update-status.json"),
    JSON.stringify({ state: "done", version: "0.2.2", message: "Updated." }),
  );
  expect((await readStatus()).state).toBe("done");
});

/**
 * Rollback, which the host records and the app only reports. The version is
 * never taken from a request body — a form must not be able to name the
 * release this instance runs.
 */
test("rollback is offered only when the host recorded somewhere to go", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "0.2.1";

  // Nothing recorded: a fresh instance has never updated.
  expect(await rollbackTarget()).toBeNull();

  await writeFile(join(dir, "rollback-target"), "0.2.0\n");
  expect(await rollbackTarget()).toBe("0.2.0");
});

test("it never offers to go back across a major release", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "2.0.0";

  // What a 1.17 instance records when it updates to 2.0.0.
  await writeFile(join(dir, "rollback-target"), "1.17.15\n");
  expect(await rollbackTarget()).toBeNull();

  await writeFile(join(dir, "rollback-target"), "2.0.1\n");
  process.env.SENTRELLO_VERSION = "2.1.0";
  expect(await rollbackTarget()).toBe("2.0.1");
});

test("it offers nothing when the running version isn't a number", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  await writeFile(join(dir, "rollback-target"), "1.17.15\n");

  // Unset reads as "unknown"; an instance whose lookup failed records "latest".
  // Either way the major can't be compared, so a button could go back across it.
  delete process.env.SENTRELLO_VERSION;
  expect(await rollbackTarget()).toBeNull();
  process.env.SENTRELLO_VERSION = "latest";
  expect(await rollbackTarget()).toBeNull();
});

test("it never offers to go back to what is already running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "0.2.1";

  // Left over from a rollback that already happened. Offering it would restart
  // the business to arrive exactly where it started.
  await writeFile(join(dir, "rollback-target"), "0.2.1\n");
  expect(await rollbackTarget()).toBeNull();
});

/**
 * An instance follows the `latest` tag, so after a rollback its recorded
 * target is the word "latest". The agent accepts only digits and dots — that
 * string reaches a root command line — so a button offering it would always
 * fail. Found by the release upgrade check, not by a test.
 */
test("it does not offer a rollback the host would refuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "0.2.0";

  await writeFile(join(dir, "rollback-target"), "latest\n");
  expect(await rollbackTarget()).toBeNull();

  await writeFile(join(dir, "rollback-target"), "0.1.28\n");
  expect(await rollbackTarget()).toBe("0.1.28");
});

/**
 * A host whose image is built by its own deploy script may carry more than
 * the published one. Updating from Settings there would swap it for the
 * published image.
 */
test("a host whose version is set by its deploy says so", () => {
  const saved = process.env.SENTRELLO_MANAGED;
  try {
    process.env.SENTRELLO_MANAGED = undefined;
    expect(managedExternally()).toBe(false);

    process.env.SENTRELLO_MANAGED = "script";
    expect(managedExternally()).toBe(true);
  } finally {
    process.env.SENTRELLO_MANAGED = saved;
  }
});

/**
 * Whether a newer release exists is asked of GitHub, and only when somebody
 * presses for it. Without it an instance has no way to be told an update
 * exists, and therefore no way to decide to wait until Friday.
 */
test("the newest release is asked of GitHub, and nothing about this instance goes with the question", async () => {
  const asked: { url: string; init: RequestInit }[] = [];
  const latest = await checkForUpdates(async (url, init) => {
    asked.push({ url, init });
    return Response.json({ tag_name: "v1.17.15" });
  });

  // The tag without its `v`: this is what the host is handed to update to,
  // and it accepts digits and dots only.
  expect(latest).toBe("1.17.15");
  expect(isNewer(latest ?? "", "v1.17.14+e4e88f1")).toBe(true);

  expect(asked).toHaveLength(1);
  expect(asked[0]?.url).toBe(
    "https://api.github.com/repos/Sentrello/Sentrello/releases/latest",
  );
  // A question, with no body, and nothing in the headers but what GitHub
  // requires of any client.
  expect(asked[0]?.init.method).toBeUndefined();
  expect(asked[0]?.init.body).toBeUndefined();
  expect(asked[0]?.init.headers).toEqual({
    accept: "application/vnd.github+json",
    "user-agent": "sentrello",
  });
  // And a deadline: a request that waits for ever holds the screen with it.
  expect(asked[0]?.init.signal).toBeInstanceOf(AbortSignal);
});

test("no usable answer is no answer, rather than a failure or a guess", async () => {
  const answers: (() => Response | Promise<Response>)[] = [
    // GitHub is rate-limiting, or the repository has no release yet.
    () => new Response("{}", { status: 403 }),
    () => new Response("{}", { status: 404 }),
    // An answer of a shape nobody expected.
    () => Response.json({}),
    () => Response.json({ tag_name: 42 }),
    () => new Response("<html>a proxy's own page</html>"),
    // A release candidate: not something this button offers a business.
    () => Response.json({ tag_name: "v2.0.0-rc1" }),
    // A tag that would be handed to a command line on the host.
    () => Response.json({ tag_name: "v1.0.0; rm -rf /" }),
    // No network at all.
    () => Promise.reject(new Error("getaddrinfo ENOTFOUND api.github.com")),
  ];
  for (const answer of answers) {
    expect(await checkForUpdates(async () => answer())).toBeNull();
  }
});

/**
 * One release, two spellings, both of them in the field.
 *
 * `SENTRELLO_VERSION` is set per host, and on 29 September 2026 two hosts on
 * the same tag were seen answering `v0.53.0` and `0.53.0` — the same release,
 * spelled by whoever wrote the environment file. Two checks compared these
 * with `===` and got it wrong in both directions: a rollback offered to the
 * version already running, and a finished-update banner that never cleared.
 */
test("v0.53.0 and 0.53.0 are one release", () => {
  expect(sameRelease("v0.53.0", "0.53.0")).toBe(true);
  expect(sameRelease("0.53.0", "v0.53.0")).toBe(true);
  expect(sameRelease("v0.53.0+e4e88f1", "0.53.0")).toBe(true);
  expect(sameRelease("0.53.0", "0.53.1")).toBe(false);
  // A shorter version is not the same release as a longer one: 0.53 is not a
  // thing this product tags, and guessing the missing part is how a rollback
  // gets offered to the wrong place.
  expect(sameRelease("0.53", "0.53.0")).toBe(false);
  // "unknown" is what a checkout reports, and it matches only itself.
  expect(sameRelease("unknown", "0.53.0")).toBe(false);
  expect(sameRelease("unknown", "unknown")).toBe(true);
});

test("the spelling does not resurrect a finished update", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "v0.53.0";

  await writeFile(
    join(dir, "update-status.json"),
    JSON.stringify({ state: "done", version: "0.53.0", message: "Updated." }),
  );
  expect((await readStatus()).state).toBe("idle");
});

test("nor does it offer a rollback to the version already running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sentrello-updates-"));
  process.env.SENTRELLO_DATA_DIR = dir;
  process.env.SENTRELLO_VERSION = "v0.53.0";

  await writeFile(join(dir, "rollback-target"), "0.53.0\n");
  expect(await rollbackTarget()).toBeNull();
});
