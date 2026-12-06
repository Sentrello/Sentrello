import { expect, test } from "bun:test";
/**
 * A request value stored, or acted on, without being read for what it is.
 *
 * The shared sweep in `@sentrello/db/request-coercion-sweep` (run by
 * `packages/pro-core/src/request-values-are-checked.test.ts`) catches a value
 * coerced with `String()` or `Number()`, a flag compared with `true` and a
 * shape guessed with `typeof`. It passed for weeks over five shapes that do
 * the same damage with no coercion in sight, all found on 13 October:
 *
 * - `description: (body.description as string) ?? null` — a cast is a claim
 *   about what a caller sends, so `{}` was stored as "[object Object]" and
 *   `5` as the text "5";
 * - `patch[field] = body[field] ?? null`, and `notes: body.notes ?? null` in a
 *   write — the same thing with no cast at all, which is how "next week"
 *   reached a `date` column and came back a 500;
 * - `body.holidays.map(String)` — every entry flattened, and the ones that no
 *   longer looked like dates dropped, so the calendar PUT answered 200 with a
 *   holiday missing;
 * - `body.archived ? new Date() : null` — truthiness as a flag, so "false"
 *   archived the project;
 * - `dayFrom(body.dueDate)`, `new Date(body.x)` — a day reader that answers
 *   null, or an Invalid Date, for anything it cannot read, and a route that
 *   took that as "no date".
 *
 * Each is read through `@sentrello/db/request-values` or a bundle's
 * `asDayOrNothing` now, which refuse a wrong type with a 400 naming the field.
 *
 * A request value is `body` or `payload` anywhere, a name bound from
 * `c.req.json()`, `c.req.parseBody()`, `c.req.formData()` or a whole
 * `c.req.query()` in that file, or one value read by name from the address
 * with `c.req.query("x")`, `c.req.queries("x")` or `c.req.param("x")` —
 * narrower than the shared sweep, which follows values into helpers. Known
 * limit: a value renamed on the way (`const notes = body.notes`) and then
 * stored is not seen here; the shared sweep's tracking is not exported.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript-api";
import { SWEPT } from "./families";

const REPO = resolve(import.meta.dir, "..", "..");
const SKIP = new Set(["node_modules", ".git", "dist", "drizzle", "build"]);

function sources(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, found);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      found.push(path);
  }
  return found;
}

const READS = /^c\.req\.(json|parseBody|formData|query|queries)$/;
/** One value from the address: `c.req.query("archived")`, `c.req.param("id")`. */
const ADDRESS_READS = /^c\.req\.(query|queries|param)$/;
const COERCERS = new Set(["String", "Number", "Boolean"]);
const DAY_READERS = new Set(["dayFrom", "dateFrom"]);

/**
 * Whether an initializer is the request read itself, past `await`, a cast,
 * parens and `.catch(…)` — and not a call the read was handed to, which is
 * how `const plan = await priceBudget(orgId, await c.req.json())` would
 * otherwise make the priced plan a request value.
 */
function isRequestRead(node: ts.Expression, file: ts.SourceFile): boolean {
  let at = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(at) ||
      ts.isAsExpression(at) ||
      ts.isAwaitExpression(at)
    ) {
      at = at.expression;
    } else if (
      ts.isCallExpression(at) &&
      ts.isPropertyAccessExpression(at.expression) &&
      at.expression.name.text === "catch"
    ) {
      at = at.expression.expression;
    } else break;
  }
  if (!ts.isCallExpression(at)) return false;
  const read = at.expression.getText(file);
  // A whole `c.req.query()` is an object of fields; `c.req.query("x")` is one.
  return READS.test(read) && !(ADDRESS_READS.test(read) && at.arguments.length);
}

/** The names a request value arrives under in one file. */
function requestNames(file: ts.SourceFile): Set<string> {
  const names = new Set(["body", "payload"]);
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isRequestRead(node.initializer, file)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

/**
 * `body.x`, `body?.x` or `body[x]` — a field of a request value — or one
 * value read from the address by name, `c.req.query("archived")`, which is
 * text a caller typed, just as a body field is whatever they sent.
 */
function isField(node: ts.Node, names: Set<string>): boolean {
  if (
    ts.isCallExpression(node) &&
    node.arguments.length > 0 &&
    ADDRESS_READS.test(node.expression.getText())
  ) {
    return true;
  }
  return (
    (ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)) &&
    ts.isIdentifier(node.expression) &&
    names.has(node.expression.text)
  );
}

/** The field a value is, past parens and a `??` or `||` default. */
function bareField(node: ts.Expression, names: Set<string>): boolean {
  let at = node;
  for (;;) {
    if (ts.isParenthesizedExpression(at)) at = at.expression;
    else if (
      ts.isBinaryExpression(at) &&
      (at.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        at.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      at = at.left;
    } else break;
  }
  return isField(at, names);
}

/** Whether `node` sits inside a `.values(…)` or `.set(…)` write. */
function inWrite(node: ts.Node): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at) || ts.isBlock(at)) return false;
    if (
      ts.isCallExpression(at) &&
      ts.isPropertyAccessExpression(at.expression) &&
      ["values", "set"].includes(at.expression.name.text)
    ) {
      return true;
    }
  }
  return false;
}

function mentions(node: ts.Node, text: string, file: ts.SourceFile): boolean {
  return node.getText(file).includes(text);
}

/**
 * Whether the field was refused above, in a function it sits in: an `if` that
 * asks a function or `typeof` about exactly this field and returns or throws.
 * `if (!isInterval(body.interval)) return …` and then `patch.interval =
 * body.interval` is a value read for what it is, just not by a helper.
 */
function refusedAbove(
  field: string,
  node: ts.Node,
  file: ts.SourceFile,
): boolean {
  let found = false;
  const asks = (at: ts.Node): boolean =>
    (ts.isCallExpression(at) &&
      at.arguments.some((arg) => arg.getText(file) === field)) ||
    (ts.isTypeOfExpression(at) && at.expression.getText(file) === field) ||
    (ts.forEachChild(at, (child) => asks(child) || undefined) ?? false);
  const leaves = (at: ts.Node): boolean =>
    ts.isReturnStatement(at) ||
    ts.isThrowStatement(at) ||
    (ts.forEachChild(at, (child) => leaves(child) || undefined) ?? false);
  const visit = (at: ts.Node) => {
    if (found || at.getStart(file) >= node.getStart(file)) return;
    if (
      ts.isIfStatement(at) &&
      asks(at.expression) &&
      leaves(at.thenStatement)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(at, visit);
  };
  // Each function it sits in, outwards: the refusal is usually in the route
  // and the write in a transaction's callback inside it.
  for (let at = node.parent; at && !found; at = at.parent) {
    if (ts.isFunctionLike(at)) ts.forEachChild(at, visit);
  }
  return found;
}

function unreadSites(repo: string, where: string[]): string[] {
  const out: string[] = [];
  for (const path of where.flatMap((dir) => sources(join(repo, dir)))) {
    const file = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const names = requestNames(file);
    const lines = new Set<number>();
    const flag = (node: ts.Node) =>
      lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line);

    const visit = (node: ts.Node) => {
      // A field cast to a type: `body.x as string`.
      if (ts.isAsExpression(node) && isField(node.expression, names)) {
        flag(node);
      }
      // A field written as it came: `notes: body.notes ?? null` in a write.
      if (
        ts.isPropertyAssignment(node) &&
        bareField(node.initializer, names) &&
        inWrite(node) &&
        !refusedAbove(node.initializer.getText(file), node, file)
      ) {
        flag(node);
      }
      // Or copied onto what a write is built from: `patch[k] = body[k]`.
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (ts.isPropertyAccessExpression(node.left) ||
          ts.isElementAccessExpression(node.left)) &&
        bareField(node.right, names) &&
        !refusedAbove(node.right.getText(file), node, file)
      ) {
        flag(node);
      }
      // Every entry flattened: `body.ids.map(String)`.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["map", "filter"].includes(node.expression.name.text) &&
        isField(node.expression.expression, names) &&
        node.arguments.some(
          (arg) => ts.isIdentifier(arg) && COERCERS.has(arg.text),
        )
      ) {
        flag(node);
      }
      // Truthiness as a flag: `body.archived ? new Date() : null`, where
      // neither branch reads the field it asked about.
      if (
        ts.isConditionalExpression(node) &&
        isField(node.condition, names) &&
        !mentions(node.whenTrue, node.condition.getText(file), file) &&
        !mentions(node.whenFalse, node.condition.getText(file), file)
      ) {
        flag(node);
      }
      // A day read by something that answers nothing instead of refusing.
      if (
        (ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          DAY_READERS.has(node.expression.text) &&
          node.arguments[0] &&
          isField(node.arguments[0], names)) ||
        (ts.isNewExpression(node) &&
          node.expression.getText(file) === "Date" &&
          node.arguments?.[0] &&
          isField(node.arguments[0], names))
      ) {
        flag(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    for (const line of [...lines].sort((a, b) => a - b)) {
      out.push(`${relative(repo, path)}:${line + 1}`);
    }
  }
  return out;
}

const WHY =
  "a request value stored or acted on without being read for what it is — " +
  "read it with asTextOrNothing, asWholeNumber, asFlag, asIdOrNothing " +
  "(@sentrello/db/request-values) or the bundle's asDayOrNothing, which " +
  "refuse a wrong type with a 400 naming the field";

test("there is source to sweep", () => {
  expect(sources(join(REPO, "packages", "modules")).length).toBeGreaterThan(50);
});

test("no route stores, flattens or reads as a flag a request value it never read", () => {
  // The modules in `SWEPT`: see `families.ts` for how that list grows.
  const offenders = unreadSites(
    REPO,
    SWEPT.map((dir) => relative(REPO, dir)),
  );
  expect(offenders, `${WHY}:\n    ${offenders.join("\n    ")}`).toEqual([]);
}, 60_000);

test("the sweep sees each shape, and not the fix", () => {
  const { mkdtempSync, writeFileSync, mkdirSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const repo = mkdtempSync(join(tmpdir(), "unread-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(
    join(repo, "src", "route.ts"),
    [
      'app.post("/a", async (c) => {',
      "  const raw = (await c.req.json()) as Record<string, unknown>;",
      "  const a = (raw.description as string) ?? null;",
      "  await db.insert(t).values({ notes: raw.notes ?? null });",
      "  patch[field] = raw[field] ?? null;",
      "  const days = raw.holidays.map(String);",
      "  const at = raw.archived ? new Date() : null;",
      "  const due = dayFrom(raw.dueDate);",
      "  const when = new Date(raw.paidAt);",
      '  const b = asTextOrNothing(raw.description, "description");',
      '  await db.insert(t).values({ notes: asTextOrNothing(raw.notes, "notes") });',
      '  patch.endsOn = asDayOrNothing(raw.endsOn, "endsOn");',
      "  const c2 = raw.asOf ? demandDate(raw.asOf) : new Date();",
      '  const d = asFlag(raw.archived, "archived", false) ? new Date() : null;',
      "  if (!isInterval(raw.interval)) return c.json({}, 400);",
      "  patch.interval = raw.interval;",
      "  if (!Number.isInteger(raw.amountCents)) return c.json({}, 400);",
      "  await db.transaction(async (tx) => tx.insert(t).values({ amountCents: raw.amountCents }));",
      "  if (raw.kind !== undefined) patch.kind = raw.kind;",
      "  const plan = await price(orgId, await c.req.json());",
      "  await db.insert(t).values({ name: plan.name });",
      '  const gone = c.req.query("archived") ? isNotNull(t.archivedAt) : undefined;',
      '  const since = new Date(c.req.query("since"));',
      '  const sort = c.req.query("sort") as SortKey;',
      "  const q = c.req.query();",
      "  const old = q.archived ? isNotNull(t.archivedAt) : undefined;",
      '  const shown = asFlag(c.req.query("archived"), "archived", false);',
      '  const wanted = c.req.query("archived") === "1" ? isNotNull(t.archivedAt) : undefined;',
      "});",
      "function elsewhere(row: Row) {",
      "  const e = row.archived ? new Date() : null;",
      "  out.x = row.notes ?? null;",
      "}",
    ].join("\n"),
  );
  expect(unreadSites(repo, ["src"])).toEqual([
    "src/route.ts:3",
    "src/route.ts:4",
    "src/route.ts:5",
    "src/route.ts:6",
    "src/route.ts:7",
    "src/route.ts:8",
    "src/route.ts:9",
    "src/route.ts:19",
    "src/route.ts:22",
    "src/route.ts:23",
    "src/route.ts:24",
    "src/route.ts:26",
  ]);
});
