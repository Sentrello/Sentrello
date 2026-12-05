import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The three properties of the till's layout that a browser is not needed for.
 *
 * Everything else about a small screen — how far down the page the total is,
 * what a target measures once it is drawn — is a question only a browser can
 * answer, and `scripts/smoke.ts` asks it on every run. These three are true or
 * false in the source, and each of them is a thing that was wrong.
 */
const here = import.meta.dir;
const style = readFileSync(join(here, "index.css"), "utf8");

/**
 * Every screen file, not just the one screens used to live in.
 *
 * This read `index.tsx` alone, which was true while that was the only file
 * with screens in it. The room moved into `room.tsx` on 2 October and both of
 * its screens were reported as missing the target floor — they were not, the
 * check simply could not see them. A guard that cannot see its input reports
 * the right alarm for the wrong reason, which is worse than silence because
 * the fix it suggests is not the fix.
 */
const sources = readdirSync(here)
  .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))
  .map((name) => readFileSync(join(here, name), "utf8"));
const screen = sources.join("\n");

/**
 * The target floor is a rule, so every screen has to be inside it.
 *
 * 28 controls on this module were under 44px, including the row that voids a
 * line at 20. The fix is one CSS rule rather than a size on each, which only
 * works for the screens that opt in — so a fourth screen added without the
 * class would be a fourth screen with no floor and nothing to say so.
 */
test("every screen the till registers is inside the target floor", () => {
  const registered = [...screen.matchAll(/registerScreen\("[^"]+",\s*(\w+)\)/g)]
    .map((m) => m[1] as string)
    .sort();
  expect(registered.length).toBeGreaterThan(2);

  const uncovered = registered.filter((component) => {
    // Found in whichever file defines it, exported or not.
    const source =
      sources.find((file) => file.includes(`function ${component}(`)) ?? "";
    const from = source.indexOf(`function ${component}(`);
    /*
     * The next declaration, exported or not.
     *
     * This looked for `\nfunction ` alone, which is every screen in
     * `index.tsx` and none of the ones in `room.tsx` — those are
     * `export function`, so the slice ran to the end of the file and found the
     * next screen's class. The check then passed for a screen with no floor at
     * all, which was proved by deleting one and watching it stay green.
     */
    const next = source.slice(from + 1).search(/\n(?:export\s+)?function\s/);
    const body =
      next === -1 ? source.slice(from) : source.slice(from, from + 1 + next);
    // The root element of each screen, which is what the descendant selector
    // in the stylesheet hangs off.
    return !/className=[{"`]*["`]till[\s"`]/.test(body);
  });
  expect(uncovered).toEqual([]);
});

test("and the floor itself is still there, at the height a thumb needs", () => {
  expect(style).toContain(".till button");
  expect(/min-height:\s*44px/.test(style)).toBe(true);
  // A checkbox stretched to 44px is a 44px box, not a 44px target, so it is
  // sized rather than floored — and if that exclusion goes, so does the reason.
  expect(style).toContain('input:not([type="checkbox"])');
});

/**
 * How a sale was paid is an argument, and never read back out of state.
 *
 * The bar at the foot of a small screen offers cash and card as two buttons,
 * so the press that chooses the method is the press that takes the money —
 * and React does not apply `setMethod` until the next render. Read from state
 * inside the request, every card sale rung from the bar goes out as cash: the
 * drawer short by the day's card takings, and a ledger that says the money is
 * in a box it was never in.
 *
 * This file already records two bugs of that exact shape, both found by
 * somebody at a counter rather than by a test. This is the test.
 */
test("the tender sends the method it was given, not the one in state", () => {
  const from = screen.indexOf("const tender = useMutation(");
  expect(from).toBeGreaterThan(0);
  const body = screen.slice(from, screen.indexOf("\n  });", from));

  /*
   * Taken as an argument at all.
   *
   * The argument became an object on 2 October, when a bill learned to split:
   * a payment now carries which share it settles as well as how it was paid,
   * and both have to come from the press rather than from state. The shape
   * changed; the rule did not.
   */
  expect(body).toMatch(/mutationFn: \(\{\s*\n?\s*how,/);
  expect(body).toContain('how: "cash" | "card"');
  // And the queue, which is the path that runs when nothing answers, is given
  // the same argument rather than re-reading the screen.
  expect(body).toMatch(/onError: async \(error, \{ how/);

  /*
   * Every decision inside is made on the argument. `method: "POST"` is the
   * HTTP verb and is left alone; anything else naming `method` is the state
   * reaching back into the request.
   */
  const fromState = body.split("\n").filter(
    (line) =>
      /\bmethod\b/.test(line) &&
      !line.includes('method: "POST"') &&
      !line.includes("method: how") &&
      // `partId` travels with it and is read from the same argument; a line
      // mentioning it is not the state reaching back in.
      !line.includes("partId") &&
      !line.trimStart().startsWith("*") &&
      !line.trimStart().startsWith("//"),
  );
  expect(fromState).toEqual([]);
});
