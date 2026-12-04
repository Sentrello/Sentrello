import { expect, test } from "bun:test";
import { join } from "node:path";
import { registerForTest } from "@sentrello/module-sdk";
import {
  navAsked,
  screensDrawn,
  uiSource,
} from "@sentrello/module-sdk/nav-screens";
import { MODULES } from "./modules";

/**
 * Every door opens onto something, and every room has a door — for all nine
 * modules at once.
 *
 * A module's routes are TypeScript the host imports; its screens are a bundle
 * the browser fetches. Nothing at runtime connects the two, so a nav id with
 * nothing behind it renders a blank panel, which looks exactly like a broken
 * one. `mod-links` shipped its first commit with three doors onto nothing and
 * Booking shipped six, and `mod-links` was the only module here that checked.
 *
 * The answer lives in the SDK because three bundles across the product asked
 * this and each had written its own copy — the same arrangement that left
 * this repository with nine drifted copies of the drift walk. The modules come
 * from `MODULES`, which a test beside it holds against what is on disk, so a
 * tenth module is swept the day it is added rather than the day somebody
 * remembers.
 *
 * All nine were sound when this was written: it is a ratchet, not a sweep.
 */
const ui = (name: string) =>
  screensDrawn(
    uiSource(
      join(import.meta.dir, "..", "modules", `mod-${name}`, "ui", "src"),
    ),
  );

const nav = (mod: unknown) =>
  navAsked((spy) =>
    registerForTest(mod as never, undefined, () => true, {
      registerNav: spy,
    } as never),
  );

/**
 * Ids a bundle still answers to although nothing points at them any more.
 *
 * Each is a page that moved while older hosts were still asking for it under
 * its old name. Named here rather than excused inside the scan, so removing
 * one is a decision somebody makes rather than a line that quietly stops
 * mattering.
 */
const KEPT_FOR_OLDER_HOSTS: Record<string, string[]> = {
  // The Share page moved and grew; the line above it in the bundle says so.
  scheduling: ["booking-links"],
  /*
   * The settings panel with every tab showing. Its six tabs are pages of the
   * module and the menu points at those; this one was a door onto all of
   * them sitting above all of them, and it stays registered only so an old
   * bookmark still opens something.
   */
  newsletter: ["newsletter-settings"],
};

for (const [name, mod] of Object.entries(MODULES)) {
  test(`mod-${name}: every nav entry has a screen behind it`, () => {
    const { pages } = nav(mod);
    // Matching nothing would pass the assertion below it.
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.filter((id) => !ui(name).draws(id))).toEqual([]);
  });

  /**
   * The other direction, which catches the tidier mistake: a screen renamed
   * in the bundle and not in the nav is dead code that looks alive.
   */
  test(`mod-${name}: every screen is reachable from the nav`, () => {
    const { all } = nav(mod);
    const { named } = ui(name);
    const kept = KEPT_FOR_OLDER_HOSTS[name] ?? [];
    expect(named.size).toBeGreaterThan(0);
    expect(
      [...named].filter((id) => !all.includes(id) && !kept.includes(id)),
    ).toEqual([]);
  });
}
