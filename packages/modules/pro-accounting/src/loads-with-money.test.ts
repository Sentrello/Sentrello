import { expect, test } from "bun:test";
import { join } from "node:path";
import type { EntitlementNeed, SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * `requires: ["money"]` resolves against the real thing, not a name that
 * happens to match.
 *
 * `bundle-contract.test.ts` proves this package imports nothing the
 * container will not resolve. It does not prove the one line that decides
 * whether the bundle loads at all: pro-core's own `requires` named a module
 * that had stopped existing, twice, and both times the package naming it was
 * entitled, installed, and silently absent from every instance running it —
 * with nothing short of opening `/healthz` and counting to say so.
 *
 * This runs the real `pro-accounting` and the real `money` through the
 * production loader — the same `loadModules` that `apps/server/src/loader.ts`
 * calls on every boot — with entitlement forced on and no licence involved at
 * all. Costs nothing and needs no signing key: if `money`'s id ever changes,
 * or this package's `requires` drifts from it, this fails before either
 * reaches a licensed instance.
 *
 * Loaded at run time rather than imported at the top, for the reason
 * `gates.test.ts` gives for its own siblings: a static import across the
 * repository boundary pulls a package this build does not own into its
 * project references, and `tsc -b` starts writing build output into Core's
 * source tree.
 */
const core = join(import.meta.dir, "../../../..");

test("pro-accounting loads through the real dependency pass, on money alone", async () => {
  const { default: money } = (await import(
    `${core}/packages/modules-free/money/src/index.ts`
  )) as { default: SentrelloModule };
  const { loadModules } = (await import(
    `${core}/apps/server/src/loader.ts`
  )) as {
    loadModules: (
      app: ReturnType<typeof createModuleApp>,
      entitled: (need: EntitlementNeed) => boolean,
      modules: SentrelloModule[],
    ) => { loaded: string[] };
  };

  const { loaded } = loadModules(createModuleApp(), () => true, [
    money,
    proAccounting,
  ]);

  expect(loaded).toContain("money");
  expect(loaded).toContain("pro-accounting");
});
