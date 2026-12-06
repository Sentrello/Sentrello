import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { MOD } from "./families";

/**
 * No module here writes an invoice row. They all go through the door.
 *
 * `raiseInvoice` is what a module calls when something that happened turns into
 * money owed: an appointment that was kept, a subscription period that came
 * round, a mid-period change. It does the handful of things every raised
 * invoice needs and that are each easy to half-do — a number from the shared
 * sequence, the rate the currency was worth today, the totals, the entry in the
 * books, and whether the business's prices already contain the tax.
 *
 * That last one is why this guard exists. On 4 October 2026 the door itself did
 * not read it, so every invoice it raised was net-quoted whatever the business
 * had said, and a UK plan of £120 including VAT billed £144 — every month, to
 * every subscriber. One fix at the door mended all three callers at once, which
 * is only true for as long as they are all still using it. A module that grows
 * its own insert has opted out of every one of those answers, and the way that
 * shows up is not a failure but a wrong amount.
 *
 * So: nothing in this repository inserts into `invoices` or `invoice_lines`.
 * If something genuinely must, it says why above the line with a
 * `raises-its-own:` note — and that note is an argument to have, not a
 * formality.
 */

const REPO = resolve(import.meta.dir, "..", "..");
const CODE = /\.(ts|tsx)$/;
const SKIP = new Set(["node_modules", ".git", "dist", "drizzle", "build"]);
const WRITES_A_DOCUMENT =
  /\.insert\(\s*schema\.(invoices|invoiceLines)\s*\)|insert into\s+invoice/i;
const EXCUSED = /raises-its-own:\s*\S/;
const IS_COMMENT = /^\s*(\/\/|\*|\/\*)/;
const EXCUSE_WITHIN = 14;

function sources(dir: string, found: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return found;
  }
  for (const name of entries) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      sources(full, found);
    } else if (CODE.test(name) && !name.includes(".test.")) {
      found.push(full);
    }
  }
  return found;
}

// The `mod-*` family: see `families.ts` for why a guard here names one.
const FILES = MOD.flatMap((dir) => sources(dir));

/** A sweep over nothing passes for ever. */
test("there is module source to sweep", () => {
  expect(FILES.length).toBeGreaterThan(50);
});

/**
 * And the door is actually being used, or this is a rule about an absence.
 *
 * Two modules bill: scheduling, for an appointment that was kept, and
 * subscriptions, for a period and for a mid-period change. If that count ever
 * reaches nought, either billing left this repository or somebody has routed
 * around the door in a way the sweep below did not recognise.
 */
test("modules bill through raiseInvoice", () => {
  const callers = FILES.filter((file) =>
    /raiseInvoice\(/.test(readFileSync(file, "utf8")),
  );
  expect(callers.length).toBeGreaterThanOrEqual(2);
});

test("no module writes an invoice row of its own", () => {
  const offenders: string[] = [];
  for (const file of FILES) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!WRITES_A_DOCUMENT.test(line) || IS_COMMENT.test(line)) return;
      const above = lines.slice(Math.max(0, i - EXCUSE_WITHIN), i);
      if (above.some((l) => IS_COMMENT.test(l) && EXCUSED.test(l))) return;
      offenders.push(`${relative(REPO, file)}:${i + 1}`);
    });
  }

  expect(
    offenders,
    `these write an invoice without going through raiseInvoice, so they answer none of the questions it answers — the number, the rate, the books, and whether the business's prices already contain the tax:\n    ${offenders.join("\n    ")}`,
  ).toEqual([]);
});
