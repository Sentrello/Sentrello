import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A checkout takes one database connection, and this is what keeps it to one.
 *
 * `placeOrder` holds a transaction and an advisory lock while it cancels the
 * previous attempt, prices the basket and writes the order. Every helper it
 * reached for used to go back to the pool for a connection of its own, so
 * one checkout held one and needed a second to finish. The pool is ten: ten
 * simultaneous checkouts leave ten transactions each waiting for an eleventh
 * that cannot arrive, nothing times out, and the whole instance stops
 * answering — every screen of every module, because they all share the pool,
 * with Postgres perfectly happy throughout.
 *
 * It is not only a deadlock. A helper writing on another connection writes
 * *outside* the transaction, so a checkout that failed half way had already
 * cancelled the earlier order and released its stock with nothing in its
 * place, and no rollback could reach it.
 *
 * Twenty-two functions are reachable from inside that transaction. Every one
 * of them now takes the caller's connection, and a twenty-third added next
 * year will not — which is what this is for. A runtime test cannot see it:
 * the deadlock needs ten customers at once and the correctness bug needs a
 * failure at exactly the wrong moment, so the only honest place to check is
 * the source.
 */
const HERE = import.meta.dir;

const sources = Object.fromEntries(
  readdirSync(HERE)
    .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
    .map((f) => [f, readFileSync(join(HERE, f), "utf8")]),
);

/** A function's parameter list and body, wherever in the module it lives. */
function declaration(name: string) {
  for (const [file, src] of Object.entries(sources)) {
    const found = src.match(
      new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"),
    );
    if (!found?.index) continue;
    const open = found.index + found[0].length - 1;
    let depth = 0;
    let closeParams = open;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === "(") depth += 1;
      else if (src[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          closeParams = i;
          break;
        }
      }
    }
    /*
     * The brace that opens the body is the one whose match sits at the start
     * of a line. A return type can be a multi-line object of its own, and
     * taking the first brace after the parameters reads the type instead.
     */
    let at = closeParams;
    for (;;) {
      const brace = src.indexOf("{", at);
      if (brace === -1) break;
      let d = 0;
      let end = brace;
      for (let i = brace; i < src.length; i += 1) {
        if (src[i] === "{") d += 1;
        else if (src[i] === "}") {
          d -= 1;
          if (d === 0) {
            end = i;
            break;
          }
        }
      }
      if (src.lastIndexOf("\n", end) === end - 1) {
        return {
          file,
          params: src.slice(open + 1, closeParams),
          body: src.slice(brace, end + 1),
        };
      }
      at = brace + 1;
    }
  }
  return null;
}

const usesThePool = (body: string) => /\bdb\s*\./.test(body);

/**
 * Comments blanked, everything else where it was.
 *
 * A call is read up to its first `;`, and a comment inside one can carry a
 * semicolon of its own — which is how this test spent a round insisting a
 * connection had not been passed while looking straight at it.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:])\/\/[^\n]*/g,
      (m, before: string) => before + " ".repeat(m.length - before.length),
    );
}

test("everything a checkout calls stays on the checkout's own connection", () => {
  const orders = sources["orders.ts"] ?? "";
  const lines = orders.split("\n");
  const start = lines.findIndex((l) =>
    l.includes("return db.transaction(async (tx) =>"),
  );
  expect(
    start,
    "placeOrder's transaction could not be found, so this test is checking nothing",
  ).toBeGreaterThan(-1);

  let depth = 0;
  let end = start;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    depth +=
      (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (depth === 0 && i > start) {
      end = i;
      break;
    }
  }

  const wrong: string[] = [];
  const seen = new Set<string>();
  const queue: { name: string; body: string }[] = [
    {
      name: "the transaction itself",
      body: lines.slice(start, end + 1).join("\n"),
    },
  ];

  while (queue.length > 0) {
    const next = queue.pop();
    if (!next || seen.has(next.name)) continue;
    seen.add(next.name);
    const body = withoutComments(next.body);
    /*
     * Every call, and every call's own arguments.
     *
     * This used to ask whether the body passed a handle to the helper
     * *anywhere*, so one `taxRateFor(…, on)` hid a `taxRateFor(…)` three lines
     * up; and it followed only helpers that took a handle, so a helper with
     * none that passed the work on — `placeOfSupply` to `shopPlace` — was never
     * opened. Both found 10 October 2026.
     */
    for (const m of body.matchAll(/(?:await|return) ([a-z][A-Za-z0-9]*)\(/g)) {
      const call = m[1] as string;
      const found = declaration(call);
      if (!found) continue;
      const takes =
        found.params.includes("on: Executor") ||
        found.params.includes("tx?: DbTx");
      const open = (m.index ?? 0) + m[0].length - 1;
      let depth = 0;
      let close = open;
      for (let i = open; i < body.length; i += 1) {
        if (body[i] === "(") depth += 1;
        else if (body[i] === ")") {
          depth -= 1;
          if (depth === 0) {
            close = i;
            break;
          }
        }
      }
      const passed = /(^|,)\s*(on|tx)\s*(,|$)/.test(
        body.slice(open + 1, close).trim(),
      );
      /*
       * Two ways to be wrong, and the second is the one that hides.
       *
       * A helper that still writes `db` and takes no handle is obvious. A
       * helper that *takes* one and is called without it looks threaded —
       * its body is all `on.` — and quietly defaults back to the pool. The
       * first draft of this test only looked for the obvious kind and
       * passed happily with `viewCheckout(checkout)` in place of
       * `viewCheckout(checkout, tx)`, which is the exact bug it exists for.
       */
      if (takes && !passed) {
        wrong.push(
          `${next.name} calls ${call}() in ${found.file} without a connection, so it falls back to the pool`,
        );
      } else if (!takes && usesThePool(withoutComments(found.body))) {
        wrong.push(
          `${next.name} calls ${call}() in ${found.file}, which asks the pool for a connection of its own — give it an \`on: Executor = db\``,
        );
      }
      if (passed || !takes) queue.push({ name: call, body: found.body });
    }
  }

  expect(
    seen.size,
    "nothing was followed, so this test is checking nothing",
  ).toBeGreaterThan(10);
  expect(
    wrong,
    `a checkout must hold one connection and these reach for a second:\n    ${wrong.join("\n    ")}`,
  ).toEqual([]);
});
