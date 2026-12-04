import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import newsletter from "./index";

/**
 * The tab strip and the sidebar are two lists of the same thing.
 *
 * Settings is one component with seven sections; `TAB_LABELS` in the bundle
 * names them, and the nav loop in `index.ts` is what puts a door on each one.
 * The two are built into different artefacts — the nav is TypeScript the host
 * imports, the strip is a bundle the browser fetches — so a section added to
 * one and not the other is silent. That is exactly how **Public pages**
 * shipped: seven labels, six nav entries, and the archive switch, the
 * subscribe page and the `List-Unsubscribe` header reachable only by typing
 * the URL of a screen nothing links to.
 */
test("every settings tab has a sidebar entry", async () => {
  const registered = new Set<string>();
  registerForTest(newsletter, undefined, () => true, {
    registerNav: (entry: { id: string }) => {
      if (entry.id.startsWith("newsletter-settings-")) {
        registered.add(entry.id.slice("newsletter-settings-".length));
      }
    },
  });

  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const labels = ui.slice(
    ui.indexOf("const TAB_LABELS"),
    ui.indexOf("const SETTINGS_TABS"),
  );
  const tabs = [...labels.matchAll(/^ {2}([a-z]+):/gm)].map(
    (m) => m[1] as string,
  );
  expect(tabs).toContain("public");
  expect(tabs.length).toBe(7);

  expect(tabs.filter((tab) => !registered.has(tab))).toEqual([]);
  expect([...registered].filter((tab) => !tabs.includes(tab))).toEqual([]);
});

/**
 * And the screen behind each door is registered.
 *
 * The bundle builds these from `TAB_LABELS` now, so this holds by
 * construction — the assertion is that it keeps being built that way rather
 * than going back to a hand-written list beside the one it copies.
 */
test("the settings screens are registered from the tab list", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  expect(ui).toContain("for (const id of Object.keys(TAB_LABELS))");
  expect(ui).toContain("registerScreen(`newsletter-settings-${id}`");
});
