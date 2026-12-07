import type { SentrelloModule } from "@sentrello/module-sdk";

/**
 * The optional modules under `packages/modules`, loaded *if they are present*.
 *
 * In a checkout they are workspace packages this one depends on, so each
 * resolves by name. They are still asked for one at a time and at runtime
 * rather than imported at the top of the host: an installation may carry some
 * and not others, and one that is absent is normal rather than an error.
 *
 * Every one that is present loads.
 */
export const OPTIONAL_MODULE_PACKAGES = [
  "@sentrello/pro-core",
  // Project Management, a package of its own.
  "@sentrello/pro-projects",
  "@sentrello/pro-accounting",
  "@sentrello/mod-scheduling",
  "@sentrello/mod-shop",
  // The POS. It needs Shop underneath it, which the module declares rather
  // than this list. Still a package of its own — a shop with no counter should
  // not carry it.
  "@sentrello/mod-pos",
  "@sentrello/mod-documents",
  "@sentrello/mod-newsletter",
  "@sentrello/mod-docs",
  "@sentrello/mod-seo",
  "@sentrello/mod-subscriptions",
  // A public redirect service with a database behind it, sharing nothing
  // with pro-core.
  "@sentrello/mod-links",
];

/**
 * Whether a failed import means "this module is not installed here".
 *
 * Absent is the overwhelmingly common case and says nothing worth logging. A
 * bundle that is present and throws is the opposite: a business losing every
 * feature that module brings. The two used to look identical here, and
 * `pro-core` was silently missing from our own instance for it — it could not resolve
 * `@sentrello/email`, and the healthz that exists to report exactly that said
 * nothing at all.
 *
 * They are told apart by which module could not be found: this one, or
 * something this one needed.
 */
export function isNotInstalled(name: string, message: string): boolean {
  return (
    message.includes(`Cannot find module '${name}'`) ||
    message.includes(`Cannot find package '${name}'`)
  );
}

function isModule(value: unknown): value is SentrelloModule {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SentrelloModule).id === "string" &&
    typeof (value as SentrelloModule).register === "function"
  );
}

/**
 * Bundles unpacked by the installer, discovered by path.
 *
 * Resolution by package name would mean writing links into the image's
 * node_modules, which the container cannot do when it runs as the customer's
 * own uid. The bundles directory is theirs and always writable, so the host
 * reads from there instead.
 */
/**
 * Bundles that were installed but would not load.
 *
 * A bundle that throws on import takes every one of its features with it —
 * deals, reports, bank import and recurring invoices at once, when it is
 * `pro-core`. That used to be a warning in a log nobody reads, which is how a
 * broken import survived several releases. It is now reported by
 * /healthz and on the settings screen.
 */
export const failedBundles: { name: string; reason: string }[] = [];

/**
 * The core a bundle says it needs, against the core that is running.
 *
 * A bundle is source, linked in at startup and run by the host's own Bun
 * against the host's own packages. So a bundle built against a core that has
 * something the running one does not simply throws on import, and the reason
 * lands in a log: `Export named 'date' not found`. That happened — a paid
 * module went dark on a customer's instance for a release that was one version
 * behind, and the only visible symptom was a feature that was not there.
 *
 * `sentrelloCore` in a bundle's package.json is the bundle saying so in
 * advance. Comparing it here turns a cryptic import error into a sentence
 * naming both versions, on /healthz and on the settings screen, where the
 * answer is `sentrello update`.
 *
 * Deliberately a minimum and not a range: bundles are published with the core
 * they were built beside, and a bundle refusing a *newer* core would make
 * every core release a coordinated release of everything ever sold.
 */
export function coreIsTooOld(running: string, needs: string): boolean {
  // An instance that cannot say what it is running is not told it is wrong;
  // a dev checkout has no version baked in and every bundle would refuse.
  if (!running || running === "unknown") return false;
  /*
   * A leading `v` and `+` build metadata are stripped first.
   *
   * `SENTRELLO_VERSION` is the image tag with the commit on the end —
   * `v0.26.7+e4e88f1` on a real host. Parsed digit by digit that yields NaN,
   * which is read below as "cannot tell" and answered `false`: the core is new
   * enough. So a bundle built against a core this instance does not have would
   * be imported anyway, and fail on an export it could not find — the cryptic
   * failure this function exists to turn into a sentence.
   */
  const parts = (v: string) =>
    (v.trim().replace(/^v/i, "").split("+")[0] ?? "")
      .split(".")
      .map((n) => Number.parseInt(n, 10));
  const [a, b] = [parts(running), parts(needs)];
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
}

async function discoverFromBundlesDir(dir: string): Promise<SentrelloModule[]> {
  const found: SentrelloModule[] = [];
  let entries: string[];
  try {
    const { readdir } = await import("node:fs/promises");
    /*
     * Directories only. A bundle is a directory; a README beside them is not a
     * bundle that failed to load, and saying so put a line on /healthz and on
     * the settings screen telling a business one of its features was broken
     * when nothing was.
     */
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return found; // no bundles directory: Core on its own
  }

  const running = process.env.SENTRELLO_VERSION ?? "unknown";

  for (const name of entries) {
    if (name.startsWith(".")) continue;
    try {
      // Asked before the import, because the import is what fails obscurely.
      const manifest = await import(`${dir}/${name}/package.json`, {
        with: { type: "json" },
      }).catch(() => null);
      const needs = (
        manifest as { default?: { sentrelloCore?: string } } | null
      )?.default?.sentrelloCore;
      if (needs && coreIsTooOld(running, needs)) {
        const reason = `it needs Sentrello ${needs} or newer, and this instance is running ${running}. Run \`sentrello update\`.`;
        failedBundles.push({ name, reason });
        console.error(`[modules] bundle ${name} did not load: ${reason}`);
        continue;
      }

      const mod: unknown = await import(`${dir}/${name}/src/index.ts`);
      const candidate = (mod as { default?: unknown }).default;
      if (isModule(candidate)) found.push(candidate);
      else {
        const reason = "it has no valid default export";
        failedBundles.push({ name, reason });
        console.error(`[modules] bundle ${name} did not load: ${reason}`);
      }
    } catch (err) {
      const reason = (err as Error).message;
      failedBundles.push({ name, reason });
      console.error(`[modules] bundle ${name} did not load: ${reason}`);
    }
  }
  return found;
}

/** Resolves whichever optional bundles are installed; missing ones are normal. */
export async function discoverOptionalModules(
  packages: string[] = OPTIONAL_MODULE_PACKAGES,
  bundlesDir = process.env.SENTRELLO_BUNDLES_DIR,
): Promise<SentrelloModule[]> {
  const found: SentrelloModule[] = [];

  // a checkout: the workspace packages, resolved by name
  for (const name of packages) {
    try {
      const mod: unknown = await import(name);
      const candidate = (mod as { default?: unknown }).default;
      if (isModule(candidate)) found.push(candidate);
      else {
        const reason = "it has no valid default export";
        failedBundles.push({ name, reason });
        console.error(`[modules] ${name} did not load: ${reason}`);
      }
    } catch (err) {
      const message = (err as Error).message ?? "";
      if (!isNotInstalled(name, message)) {
        failedBundles.push({ name, reason: message });
        console.error(`[modules] ${name} did not load: ${message}`);
      }
    }
  }

  // production: bundles the installer unpacked
  if (bundlesDir) {
    // Ids already loaded, growing as the directory is walked.
    //
    // It used to be built once and never added to, which deduplicated a bundle
    // against a linked package and not against another bundle. Two directories
    // carrying the same module id — what a renamed bundle leaves behind, since
    // the installer only removes the names it is fetching — would both
    // register, and a module whose routes are registered twice is answered by
    // whichever won the race. Half-working is worse to diagnose than dark.
    const seen = new Set(found.map((m) => m.id));
    for (const module of await discoverFromBundlesDir(bundlesDir)) {
      if (seen.has(module.id)) {
        console.error(
          `[modules] ${module.id} is installed more than once; using the first`,
        );
        continue;
      }
      seen.add(module.id);
      found.push(module);
    }
  }

  return found;
}

/**
 * A module's own tables, applied once the loader has decided what runs.
 *
 * A module installed today gets its schema on the next restart, and one that
 * declined this host never touches the database.
 *
 * **A module whose migrations fail is reported as failed, not left running.**
 * It used to log a line and carry on in `loaded`: /healthz said the instance
 * was healthy, `/api/_meta` offered the module, the rail drew it, and every
 * screen behind it answered 500 against tables that were not there. The
 * failure was real and visible only to whoever was reading stdout at the
 * moment it scrolled past — which on a customer's own server is nobody.
 *
 * Demoting it does not unregister its routes. Registration happens before
 * this, and Hono has no way to take a route back. What it does is take the
 * module out of everything that points at those routes: /healthz lists it as
 * failed, the startup banner shouts, and
 * `/api/_meta` stops offering it, so the UI never draws a door onto a room
 * with no floor. A request aimed straight at the URL still fails, and should.
 *
 * Still not fatal to the instance: the rest of the business has invoices to
 * send today, and one module's tables are not a reason to refuse all of it.
 */
export async function migrateLoadedModules(
  modules: SentrelloModule[],
  loaded: string[],
  migrate: (dir: string, table: string) => Promise<unknown>,
  log: Pick<Console, "log" | "error"> = console,
): Promise<void> {
  for (const module of modules) {
    if (!module.migrations || !loaded.includes(module.id)) continue;
    try {
      await migrate(module.migrations.dir, module.migrations.table);
      log.log(`[modules] migrated ${module.id}`);
    } catch (err) {
      const reason = `its tables could not be created: ${(err as Error).message}`;
      failedBundles.push({ name: module.id, reason });
      const at = loaded.indexOf(module.id);
      if (at >= 0) loaded.splice(at, 1);
      log.error(`[modules] ${module.id} did not load: ${reason}`);
    }
  }
}

/**
 * What an optional module is called on the Modules screen.
 *
 * The entry that opens the module itself, the one sharing its id, before
 * whichever of its entries sorts first. The till was listed as "Pass",
 * because its kitchen screen sits above the till in the menu.
 */
export function moduleLabel(
  nav: { id: string; label: string; moduleId: string }[],
  id: string,
): string {
  const own = nav.filter((n) => n.moduleId === id);
  return (own.find((n) => n.id === id) ?? own[0])?.label ?? id;
}
