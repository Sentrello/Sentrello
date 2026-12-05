import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "@sentrello/module-sdk";
import { MOD } from "./families";

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

/**
 * No module writes a machine's timestamp into something a person reads.
 *
 * "Booked Puppy Foundations — six week course for 2026-10-06T15:00:00.000" went
 * on a customer's timeline and was read by a dog trainer. It was one
 * `toISOString()` beside a `body:`, and there were three more in the same file.
 *
 * Prose takes `whenInWords(when, zone, locale)` — the business's own clock and
 * the business's own convention. ISO stays where a machine parses it: a column,
 * an API answer, an idempotency key, a filename.
 */
test("no timestamp is written into prose", () => {
  const root = join(import.meta.dir, "..", "..");
  const offenders: string[] = [];

  // The `mod-*` family: see `families.ts` for why a guard here names one.
  for (const path of MOD.flatMap((dir) => sources(dir))) {
    const text = stripComments(readFileSync(path, "utf8"));
    for (const [i, line] of text.split("\n").entries()) {
      /*
       * A template that is both a sentence and a timestamp: words a person
       * reads, with an ISO value dropped into them. A bare `toISOString()` in a
       * key, a filename or an API answer is none of this test's business, which
       * is why the pattern insists on the words.
       */
      if (!/toISOString\(\)/.test(line)) continue;
      /*
       * Whitespace in the words is what tells a sentence from an identifier.
       * `pos-tip-payout:${drawer.id}:${now.toISOString()}` is a journal entry's
       * source key — a machine reads it, it must never be translated, and the
       * first version of this flagged it.
       */
      if (!/`[A-Za-z][^`]*\s[^`]*\$\{[^}]*toISOString\(\)/.test(line)) {
        continue;
      }
      offenders.push(`${path.slice(root.length + 1)}:${i + 1}`);
    }
  }

  expect(
    offenders,
    `these put a machine's timestamp into a sentence somebody reads — use whenInWords:\n    ${offenders.join("\n    ")}`,
  ).toEqual([]);
});
