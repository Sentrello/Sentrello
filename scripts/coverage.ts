/**
 * The whole repository's line coverage, the way the badge states it.
 *
 * Lines, not statements: Bun's coverage counts lines, and that is what its
 * lcov carries. On this code a line is close to one statement, but the
 * figure is lines and is reported as lines.
 *
 * `bun test --coverage` reports only the files some test loaded. A file no
 * test ever imports is not in its table at all, so the figure it prints is
 * the coverage of the code that was tried, which flatters exactly the code
 * nobody tried. This runs the same suite, writes the lcov, then adds every
 * source file the run never loaded at its full size with nothing covered.
 *
 * An unloaded file's size is its code lines: not blank, and not a comment.
 * That is close to, not the same as, what Bun counts for a loaded file, and
 * it errs high, which counts against the figure rather than for it.
 *
 *   bun run coverage            # the suite, then the figure
 *   bun run coverage --report   # the figure from the last run's lcov
 *
 * Every tracked script counts: TypeScript and JavaScript, apps, packages,
 * modules, their screens, the scripts, the service worker. Left out are only
 * the things that are not code anybody here wrote and runs: tests,
 * declaration files, the build tools' own configuration files, and a
 * committed minified library. `EXCLUDED` is the whole list.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "coverage");

/** What is measured: every tracked script. */
export const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

/**
 * What is not: tests, declarations, the bundler's and the migration tool's
 * configuration (`vite.config.ts`, `drizzle.config.ts`), and minified
 * vendored files (`mermaid.min.js`).
 */
export const EXCLUDED =
  /\.test\.tsx?$|\.d\.ts$|(^|\/)[\w-]+\.config\.ts$|\.min\.js$/;

/** Whether a tracked file is source this figure measures. */
export function measured(file: string): boolean {
  return SOURCE.test(file) && !EXCLUDED.test(file);
}

/** Lines that hold code: not blank, and not only a comment. */
export function codeLines(text: string): number {
  let lines = 0;
  let inComment = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("*/")) inComment = false;
      continue;
    }
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      inComment = !line.includes("*/");
      continue;
    }
    lines++;
  }
  return lines;
}

/** Lines found and lines hit, per file, out of an lcov report. */
export function readLcov(
  text: string,
): Map<string, { found: number; hit: number }> {
  const files = new Map<string, { found: number; hit: number }>();
  let current = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) {
      current = line.slice(3);
      files.set(current, { found: 0, hit: 0 });
    } else if (line.startsWith("LF:")) {
      const file = files.get(current);
      if (file) file.found = Number(line.slice(3));
    } else if (line.startsWith("LH:")) {
      const file = files.get(current);
      if (file) file.hit = Number(line.slice(3));
    }
  }
  return files;
}

/** The figure: hit over found, with each unloaded file's lines all missed. */
export function whole(
  loaded: Map<string, { found: number; hit: number }>,
  unloaded: number[],
) {
  let found = 0;
  let hit = 0;
  for (const file of loaded.values()) {
    found += file.found;
    hit += file.hit;
  }
  const missing = unloaded.reduce((sum, lines) => sum + lines, 0);
  return {
    loadedPercent: found ? (100 * hit) / found : 0,
    percent: found + missing ? (100 * hit) / (found + missing) : 0,
    hit,
    found: found + missing,
  };
}

if (import.meta.main) {
  if (!process.argv.includes("--report")) {
    const run = Bun.spawnSync(
      [
        "bun",
        "test",
        "--timeout",
        "30000",
        "--coverage",
        "--coverage-reporter=lcov",
        `--coverage-dir=${out}`,
      ],
      { cwd: root, stdio: ["inherit", "inherit", "inherit"] },
    );
    if (run.exitCode !== 0) {
      console.error("The suite failed, so its coverage is not a figure.");
      process.exit(run.exitCode ?? 1);
    }
  }
  const lcov = join(out, "lcov.info");
  if (!existsSync(lcov)) {
    console.error(
      `No ${relative(root, lcov)}: run \`bun run coverage\` first.`,
    );
    process.exit(1);
  }
  /*
   * Only this repository's files. A few tests build a module in a temporary
   * directory and load it from there, and that is a fixture, not source.
   */
  const loaded = new Map(
    [...readLcov(readFileSync(lcov, "utf8"))].filter(
      // And only what is measured: `EXCLUDED` is the rule for a file a test
      // happened to load as much as for one nothing loaded.
      ([file]) =>
        !file.startsWith("../") && !file.startsWith("/") && measured(file),
    ),
  );
  const unloaded: [string, number][] = [];
  const tracked = Bun.spawnSync(["git", "ls-files"], { cwd: root })
    .stdout.toString()
    .split("\n");
  for (const file of tracked) {
    if (!measured(file) || loaded.has(file)) continue;
    const lines = codeLines(readFileSync(join(root, file), "utf8"));
    if (lines > 0) unloaded.push([file, lines]);
  }
  const figure = whole(
    loaded,
    unloaded.map(([, lines]) => lines),
  );
  unloaded.sort((a, b) => b[1] - a[1]);
  console.log(
    `\n${loaded.size} files loaded by the suite: ${figure.loadedPercent.toFixed(2)}% of their lines.`,
  );
  console.log(
    `${unloaded.length} source files loaded by nothing, counted as missed: ${unloaded.reduce((s, [, n]) => s + n, 0)} lines.`,
  );
  for (const [file, lines] of unloaded.slice(0, 10)) {
    console.log(`  ${lines}\t${file}`);
  }
  console.log(
    `\nWhole repository: ${figure.hit} of ${figure.found} lines, ${figure.percent.toFixed(2)}%.`,
  );
}
