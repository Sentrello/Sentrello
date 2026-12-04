import { expect, test } from "bun:test";
import { join } from "node:path";
import type { EntitlementNeed, SentrelloModule } from "@sentrello/module-sdk";
import { createModuleApp } from "@sentrello/module-sdk";
import proAccounting from "./index";

/**
 * The paid pages arrive under Money, in the arrangement Money decides.
 *
 * When the screens moved into this bundle their nav entries came with them,
 * and their ids are addresses somebody already relies on — bookmarks in
 * customers' browsers. Those are still pinned here.
 *
 * What is no longer this bundle's business is the *order*. Each half used to
 * number its own pages for a world where it had its own menu, and the two
 * numberings were interleaved by hand: `accounting-bills` deliberately shared
 * 30.05 with the Free half's `accounting-vat`, and the sequence held only
 * because the sort is stable and `money` loads first. That was a real
 * fragility, guarded by a real test, and it is gone — Money assigns every
 * page's order and section now, so there is no tie left to hold.
 *
 * So this pins what still matters: every paid page is under Money, none of
 * them collides with another, and each lands in a section somebody chose.
 * Checked against the real Free half through the production loader.
 */
const core = join(import.meta.dir, "../../../..");

interface NavRow {
  id: string;
  order?: number;
  parent?: string;
  section?: string;
  moduleId: string;
}

async function loadedNav(): Promise<NavRow[]> {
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
    ) => { nav: NavRow[] };
  };
  return loadModules(createModuleApp(), () => true, [money, proAccounting]).nav;
}

test("every paid page arrives under Money, in a section, with its own order", async () => {
  const nav = await loadedNav();
  const ours = nav.filter((n) => n.moduleId === "pro-accounting");

  expect(ours.length, "no paid accounting pages loaded at all").toBeGreaterThan(
    0,
  );

  // The ids are bookmarks in customers' browsers. They do not move.
  expect(ours.map((n) => n.id).sort()).toEqual([
    "accounting-assets",
    "accounting-banking",
    "accounting-bills",
    "accounting-budgets",
    "accounting-reports",
    "accounting-tax",
    "recurring",
  ]);

  for (const page of ours) {
    expect(page.parent, `${page.id} is not under Money`).toBe("money");
    expect(
      page.section,
      `${page.id} has no heading, so it renders at the top of the panel beside the dashboard — add it to SECTIONS in the Money module`,
    ).toBeTruthy();
  }
});

test("no two pages under Money share an order", async () => {
  const nav = await loadedNav();
  const under = nav.filter((n) => n.parent === "money");

  /*
   * The tie this replaces was deliberate and worked: two pages on 30.05, held
   * in sequence only by a stable sort and by `money` loading before the bundle
   * that requires it. It was correct and it was one renumbering away from
   * reshuffling a customer's sidebar with nothing failing.
   *
   * Money assigns all of these now, so a collision is a mistake rather than an
   * arrangement, and this is where it shows.
   */
  const seen = new Map<number, string>();
  const collisions: string[] = [];
  for (const page of under) {
    if (page.order === undefined) continue;
    const already = seen.get(page.order);
    if (already)
      collisions.push(`${already} and ${page.id} both on ${page.order}`);
    else seen.set(page.order, page.id);
  }

  expect(collisions, collisions.join("; ")).toEqual([]);
});

test("the sections are the ones Money names, and nothing invents its own", async () => {
  const nav = await loadedNav();
  const headings = new Set(
    nav
      .filter((n) => n.parent === "money" && n.section)
      .map((n) => n.section as string),
  );
  // Any new heading here is a decision about how a business reads its money,
  // and should be made in the Money module rather than arriving from a bundle.
  expect([...headings].sort()).toEqual([
    "Banking",
    "Getting paid",
    "Planning",
    "Settings",
    "Spending",
    "Tax",
    "The books",
  ]);
});
