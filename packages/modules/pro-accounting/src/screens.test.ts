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
