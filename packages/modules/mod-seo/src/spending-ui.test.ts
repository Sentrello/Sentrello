import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";

/**
 * Every button that spends money asks first, and says what it cost after.
 *
 * Every paid call in this module goes through `spend`, which is the only
 * place the monthly cap can be enforced. The screens threw the figure away —
 * in the module whose whole stated differentiator is answering "what is this
 * spending" — and none of them asked before spending. "Ask now" was the worst
 * of it: questions times models, capped at twenty combinations by the server,
 * so one click could be twenty of the dearest thing here with no figure in
 * front of it.
 *
 * This test used to name the five routes it knew about. Two more — keyword
 * research and "Check positions now" — were never on the list and so were
 * never asked about; the rank check is a lookup *per tracked keyword*, which
 * made it the second most expensive click on the platform. A hand-written
 * list is exactly the shape of that bug, so the list is found now: from
 * `spend` outwards, through whatever calls it, to the routes a browser can
 * reach. A paid route added next year is on the list the day it is written.
 *
 * The routes and the bundle are built into different artefacts, so this reads
 * both as text. Crude, and it catches the thing that actually happens.
 */

const ui = () => Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

/** Every top-level function in a file, with its body, by name. */
function functionsIn(source: string): { name: string; body: string }[] {
  const marks = [
    ...source.matchAll(/^(?:export )?(?:async )?function (\w+)/gm),
  ];
  return marks.map((mark, i) => ({
    name: mark[1] as string,
    body: source.slice(mark.index, marks[i + 1]?.index ?? source.length),
  }));
}

/**
 * The paid routes, found rather than listed.
 *
 * `spend` spends money; so does anything that calls it, and anything that
 * calls *that* — `/api/seo/ai-prompts/check` is two hops from it. Widen the
 * set until it stops growing, then a route registration that mentions
 * anything in the set is a route that bills the business.
 *
 * Only the ones a person can reach: `/api/seo/mcp` pays too, but it is the
 * agent's door and authenticates an agent key in its own handler rather than
 * carrying `requirePermission` — which is what tells the two apart without a
 * second hand-written list to forget to update.
 */
async function paidRoutes(): Promise<string[]> {
  const dir = import.meta.dir;
  const sources = await Promise.all(
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => Bun.file(`${dir}/${f}`).text()),
  );
  const functions = sources.flatMap(functionsIn);

  const paying = new Set(["spend"]);
  for (;;) {
    const before = paying.size;
    for (const fn of functions) {
      if (paying.has(fn.name)) continue;
      for (const name of paying) {
        if (fn.body.includes(`${name}(`)) {
          paying.add(fn.name);
          break;
        }
      }
    }
    if (paying.size === before) break;
  }

  const paths = new Set<string>();
  for (const fn of functions) {
    for (const segment of fn.body.split("ctx.app.").slice(1)) {
      const at = segment.match(/^(\w+)\(\s*"([^"]+)"/);
      if (!at || at[1] === "get") continue;
      if (!segment.includes("requirePermission(")) continue;
      for (const name of paying) {
        if (segment.includes(`${name}(`)) {
          paths.add(at[2] as string);
          break;
        }
      }
    }
  }
  return [...paths].sort();
}

/**
 * The mutation that posts to a path, by the name it is declared under.
 *
 * The nearest `const x = useMutation(` above the path is the one that calls
 * it, which is how every screen in this bundle is written.
 */
function mutationFor(source: string, path: string): string {
  const at = source.indexOf(`"${path}"`);
  expect(at, `no screen calls ${path}`).toBeGreaterThan(0);
  const declared = [
    ...source.slice(0, at).matchAll(/const (\w+) = useMutation\(/g),
  ].pop();
  expect(declared?.[1], `${path} is called outside a mutation`).toBeTruthy();
  return declared?.[1] as string;
}

test("the paid routes are found, not remembered", async () => {
  const paths = await paidRoutes();
  // Five was the list somebody kept by hand, and it was two short. A
  // derivation that finds five or fewer has stopped working.
  expect(paths.length).toBeGreaterThan(5);
  // And each one is a screen's, not a job's or the agent door's.
  for (const path of paths) expect(path.startsWith("/api/seo/")).toBe(true);
});

test("every paying call reads the cost out of its reply", async () => {
  const source = await ui();

  for (const path of await paidRoutes()) {
    const at = source.indexOf(`"${path}"`);
    expect(at, `no screen calls ${path}`).toBeGreaterThan(0);
    // The typed reply around the call has to carry `cost`, or the screen has
    // no figure to show whatever else it does.
    expect(source.slice(Math.max(0, at - 400), at)).toContain("cost: string");
  }

  // And each figure reaches a screen: four through the shared line, the
  // audit through its own, because a crawl is billed twice.
  expect([...source.matchAll(/<Spent cost=/g)]).toHaveLength(4);
  expect(source).toContain("Starting it cost {start.data.cost}");
});

test("no paying button fires on one unconfirmed click", async () => {
  const source = await ui();

  /*
   * The button that fires a paying mutation has to be a ConfirmButton, which
   * is the platform's own two-step. A plain `onClick={x.mutate}` on any of
   * these is the bug.
   */
  for (const path of await paidRoutes()) {
    const name = mutationFor(source, path);
    expect(source, `${path} fires on one click`).not.toContain(
      `onClick={() => ${name}.mutate(`,
    );
    expect(source, `${path} never asks`).toContain(
      `onConfirm={() => ${name}.mutate(`,
    );
  }
});

test("every confirmation quotes what this instance has really been charged", async () => {
  const source = await ui();

  /*
   * A price we cannot source is a price that will be wrong in front of a
   * customer: the button said "spend about $N" on a flat dollar an answer
   * while the price list said seven cents for the same call, and neither had
   * a source. What this instance has actually been charged is a fact, and it
   * is what every dialog quotes — from `typical`, the average of the usage
   * rows the spending screen already reads.
   */
  expect(source).not.toContain("at roughly a dollar each");
  expect(source).not.toContain("about a dollar per question per model");

  // One `typical(...)` per paid button, and each inside a spendMessage.
  const asked = [...source.matchAll(/message=\{spendMessage\(/g)];
  expect(asked).toHaveLength((await paidRoutes()).length);
  expect([...source.matchAll(/\btypical\("[a-z-]+"\)/g)]).toHaveLength(
    asked.length,
  );
});

test("the multiplied calls say what they are multiplying", async () => {
  const source = await ui();

  // Two numbers the screen knows and the person pressing has not multiplied:
  // questions by models for the AI check, and one lookup per tracked keyword
  // for the rank check. Both are the product, not the smaller number.
  expect(source).toContain("const asking = watched * models.length;");
  expect(source).toContain("Ask for ${asking} ${asking === 1");
  expect(source).toContain('typical("ai")');

  expect(source).toContain('typical("serp")');
  expect(source).toContain(
    "One paid lookup for every tracked keyword on this site",
  );
  expect(source).toContain("Check ${chosen.tracked} ${chosen.tracked === 1");
});
