import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createModuleApp,
  registerForTest,
  sourceFiles,
} from "@sentrello/module-sdk";
import {
  controlsFiringMutations,
  declaredRoutes,
  guardedRoutes,
  needsFor,
} from "@sentrello/module-sdk/control-permissions";
import docs from "../modules/mod-docs/src/index";
import documents from "../modules/mod-documents/src/index";
import links from "../modules/mod-links/src/index";
import newsletter from "../modules/mod-newsletter/src/index";
import pos from "../modules/mod-pos/src/index";
import scheduling from "../modules/mod-scheduling/src/index";
import seo from "../modules/mod-seo/src/index";
import shop from "../modules/mod-shop/src/index";
import subscriptions from "../modules/mod-subscriptions/src/index";
import proAccounting from "../modules/pro-accounting/src/index";
import proCore from "../modules/pro-core/src/index";
import proProjects from "../modules/pro-projects/src/index";

/**
 * A control that writes, in front of a route that asks for a permission,
 * with nothing saying so on the control.
 *
 * Core and Pro both carry this check and the reasoning is there. What is
 * different here is the route table: a module's screens call its own routes
 * *and* Core's — a document is raised against Core's contacts, a campaign
 * reads the same people — so both are read, and a control whose route lives
 * in Core is resolved exactly as one whose route lives next door.
 *
 * Thirty-one controls were found bare the day this landed, across eight of
 * the nine modules. Every one of them was a `<button>`, which is why the
 * sweep before it missed them: the kit's gated primitives take a `needs`
 * prop and a bare button has nowhere to put one. The fix is `MenuItem` where
 * there is a button to convert, and `may(...)` where there is not — a
 * checkbox has no prop to hang a permission on and asks directly instead.
 *
 * **Reads are not gated.** Disabling a control because somebody lacks `read`
 * on a screen they are already looking at is nonsense, and the nav has
 * already decided whether they see the screen.
 */
const PACKAGES = join(import.meta.dir, "..", "modules");
const CORE = join(PACKAGES, "..");

/**
 * The routes these modules actually register, asked of an app rather than
 * read out of the source.
 *
 * Core learned this on 26 September: `guardedRoutes` reads server files with
 * a regular expression, and it resolves nothing a module generates from a
 * template with a computed permission key. The test only speaks when it can
 * resolve a route, so whatever it cannot see passes in silence — which is
 * exactly the wrong way round for a guard.
 *
 * `requirePermission` tags the middleware it returns and Hono lists what it
 * has registered, so `declaredRoutes` reads the table each module enforces.
 * The scan stays beside it for Core's own routes, which these screens also
 * call and which no module here registers.
 */
const app = [
  docs,
  documents,
  links,
  newsletter,
  pos,
  scheduling,
  seo,
  shop,
  subscriptions,
  proCore,
  proAccounting,
  proProjects,
].reduce((acc, module) => registerForTest(module, acc), createModuleApp());

const routes = [
  ...declaredRoutes(app),
  ...[...sourceFiles(PACKAGES, [".ts"]), ...sourceFiles(CORE, [".ts"])]
    .filter((path) => !path.includes(".test."))
    .flatMap((path) => guardedRoutes(readFileSync(path, "utf8"))),
];

test("there are routes and screens to check", () => {
  // Either matching nothing would pass the assertion below it.
  expect(routes.length).toBeGreaterThan(50);
  expect(sourceFiles(PACKAGES, [".tsx"]).length).toBeGreaterThan(2);
});

/**
 * How much of its own subject this guard can actually see.
 *
 * Not a theoretical worry, and not Core's worry either. On 25 September the
 * resolver matched one line at a time, and a handler is rarely one line —
 * `onClick={() =>` sits above `change.mutate({` wherever the arguments are an
 * object. It reported zero ungated writes in three repositories while blind
 * to a fifth of the controls, and every assertion in this file was green
 * throughout. A guard reporting nothing is worth only the coverage behind it.
 *
 * So the coverage is pinned as well as the result. Every `.mutate(` in a
 * screen is either a control's own handler or a call from somewhere else —
 * an effect, a callback handed to a child — and the second kind is the
 * minority. Over these nine modules the resolver accounts for 228 of 237
 * today; the version it replaced managed 175. A drop means the matching
 * narrowed again, which is a fact worth a morning even when nothing else has
 * changed.
 */
test("the resolver still sees most of the writes in the tree", () => {
  let controls = 0;
  let callSites = 0;
  for (const path of sourceFiles(PACKAGES, [".tsx"])) {
    if (path.includes(".test.")) continue;
    const source = readFileSync(path, "utf8");
    controls += controlsFiringMutations(source).length;
    callSites += (source.match(/\.mutate\(/g) ?? []).length;
  }
  // A tree the test cannot read has no call sites in it, and would otherwise
  // satisfy every ratio asked of it.
  expect(callSites).toBeGreaterThan(150);
  // 0.96 today, 0.74 on the one-line resolver. The floor sits between them
  // with room, so a real refactor does not trip it and a regression does.
  expect([controls, callSites, controls / callSites > 0.8]).toEqual([
    controls,
    callSites,
    true,
  ]);
});

test("every control that writes says which permission it needs", () => {
  const bare: string[] = [];
  for (const path of sourceFiles(PACKAGES, [".tsx"])) {
    if (path.includes(".test.")) continue;
    for (const control of controlsFiringMutations(readFileSync(path, "utf8"))) {
      const needs = needsFor(control, routes);
      if (!needs || control.gated) continue;
      if (/\["read"\]$/.test(needs)) continue;
      bare.push(
        `${path.slice(PACKAGES.length + 1)}:${control.line}: \`${control.mutation}\` calls ${control.method} ${control.path}, which asks for { ${needs} }. Add needs={{ ${needs} }}.`,
      );
    }
  }
  expect(bare).toEqual([]);
});
