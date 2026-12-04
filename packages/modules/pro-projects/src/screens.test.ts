import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import {
  navAsked,
  screensDrawn,
  uiSource,
} from "@sentrello/module-sdk/nav-screens";
import bundle from "./index";

/**
 * Every door opens onto something, and every room has a door.
 *
 * The answer lives in the SDK — three bundles asked this and each had written
 * its own copy, which is the arrangement that left nine drifted copies of the
 * drift walk in the modules repository. What is left here is which bundle to
 * ask about, because a test cannot import a sibling package without dragging
 * it into this one's TypeScript program.
 */
const drawn = () => screensDrawn(uiSource(`${import.meta.dir}/../ui/src`));
const asked = () =>
  navAsked((spy) =>
    registerForTest(bundle as never, undefined, () => true, {
      registerNav: spy,
    } as never),
  );

test("every nav entry has a screen behind it", () => {
  const { pages } = asked();
  // Matching nothing would pass the assertion below it.
  expect(pages.length).toBeGreaterThan(0);
  expect(pages.filter((id) => !drawn().draws(id))).toEqual([]);
});

/**
 * The other direction, which catches the tidier mistake: a screen renamed in
 * the bundle and not in the nav is dead code that looks alive.
 */
test("every screen is reachable from the nav", () => {
  const { all } = asked();
  const { named } = drawn();
  expect(named.size).toBeGreaterThan(0);
  expect([...named].filter((id) => !all.includes(id))).toEqual([]);
});

/**
 * Anything you can save, you can open again.
 *
 * "Save this board" stores a view under whatever the board is grouped by, and
 * the box for columns of your own is optional. The picker listed only the
 * views whose grouping was `manual`, so a board saved over any of the other
 * five went into the list, appeared in the Saved boards dialog with its name
 * and its grouping beside it — and could never be opened from anywhere. The
 * only thing offered was Delete.
 *
 * Built, correct, unreachable, and visible on screen the whole time.
 *
 * The invariant is the first test: every grouping the server will store is one
 * the board can name. That is what catches the next one — a sixth grouping
 * added to `GROUPINGS` and not to the screen is a board somebody can save and
 * nobody can read. The second is a plain regression assertion; it pins a shape
 * rather than a rule, and it says so.
 */
import { GROUPINGS } from "./views";

test("every grouping the server stores is one the board can name", () => {
  const source = uiSource(`${import.meta.dir}/../ui/src`);
  expect(source.length).toBeGreaterThan(0);

  // The screen's own list, read out of the source rather than duplicated here
  // — two copies of this list is the bug one level up.
  const block = source.slice(
    source.indexOf("const GROUPINGS"),
    source.indexOf("const groupLabel"),
  );
  expect(block.length).toBeGreaterThan(0);
  const named = new Set(
    [...block.matchAll(/value: "([a-z]+)"/g)].map((m) => m[1]),
  );
  // `manual` is deliberately not offered as a grouping to pick: it is what a
  // board with columns of its own is, and it is reached by choosing that
  // board by name.
  named.add("manual");

  for (const grouping of GROUPINGS) {
    expect(
      named.has(grouping),
      `the server stores boards grouped by "${grouping}" and the board screen cannot name it`,
    ).toBe(true);
  }
});

test("the board picker offers every saved board, not one grouping's worth", () => {
  const source = uiSource(`${import.meta.dir}/../ui/src`);
  expect(source.length).toBeGreaterThan(0);

  /*
   * Tested as booleans, not with `expect(source).not.toMatch(...)`.
   *
   * That form prints the received value when it fails, and the received value
   * here is every .tsx in the bundle — 175KB of source scrolling past a
   * one-line problem. A guard nobody can read the output of is a guard
   * somebody deletes. Found by making this fail on purpose, which is the only
   * way anybody finds it.
   */
  const filtersToManual =
    /\.filter\(\s*\(v\)\s*=>\s*v\.groupBy === "manual"\s*\)/.test(source);
  expect(
    filtersToManual,
    "the board picker filters saved boards to one grouping again, so the rest cannot be opened",
  ).toBe(false);

  // And the selected value may not be gated on the grouping either, or the
  // picker reads "By person" while a saved board is the thing on screen.
  const gatedValue = source.includes(
    "value={manual ? `view:${viewId}` : groupBy}",
  );
  expect(
    gatedValue,
    "the picker's value is gated on the grouping, so a saved board shows as unselected",
  ).toBe(false);
});

/**
 * What the server could do and no screen asked for.
 *
 * Each of these answered from the first commit and was reachable only by
 * hand: who a task is for, whether its hours are billed, the kind of wait and
 * its gap, which task an hour was spent on, which job a job is part of, and
 * the budget warning that came back with every hour logged.
 */
test("the screens ask for what the routes already do", async () => {
  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/index.tsx`,
  ).text();
  for (const asks of [
    "save.mutate({ assigneeId: e.currentTarget.value || null })",
    "save.mutate({ billable: e.currentTarget.checked })",
    '<option value="blocks">',
    '<option value="relates">',
    "lagDays: Math.trunc(Number(lag))",
    "...(form.taskId ? { taskId: form.taskId } : {})",
    "setPosition(result.budget ?? null)",
    "edit.mutate({ parentId: e.currentTarget.value || null })",
  ]) {
    expect(screen, asks).toContain(asks);
  }
  // A board whose columns stand for no field sends nothing anywhere.
  expect(screen).toContain("if (readOnly) return;");
});
