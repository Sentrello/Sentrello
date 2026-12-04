import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES } from "./modules";

/**
 * The rules the sidebar has to keep, over the nine modules sold separately.
 *
 * Two of them. Settings last, which James set for the whole product; and a
 * page that leads a panel meaning to lead it, at the bottom of this file.
 *
 * Settings are the last thing in a menu, wherever you are.
 *
 * A rule for the whole product, set by James on 26 September 2026 after
 * reading Money's panel, where invoice settings sat third of four under
 * "Getting paid" — a screen opened twice a year in the middle of the ones
 * opened twice a day. Core holds its own modules to it in
 * `nav-settings-last.test.ts`; this is the same rule over the nine sold
 * separately, because a rule about the sidebar that only half the sidebar
 * follows is not a rule.
 *
 * All nine were already sound when this was written. That is the point of
 * writing it: the arrangement holds until somebody adds a page, and a module
 * author picks the number after the last one they can see. A settings entry
 * three rows up is exactly the thing not seen.
 *
 * What is *not* pinned here is the heading's wording. The Shop calls its
 * last section "Setup" and that reads better over "Delivery & tax" than
 * "Settings" would; what matters is where the section is, not which of two
 * synonyms a shopkeeper meets.
 */
interface Entry {
  id: string;
  label: string;
  parent?: string;
  section?: string;
  order?: number;
}

function navOf(mod: unknown): Entry[] {
  const found: Entry[] = [];
  registerForTest(mod as never, undefined, () => true, {
    registerNav: (entry: Entry) => found.push(entry),
  } as never);
  return found;
}

/**
 * The settings page of a module, by its id.
 *
 * Deliberately not the label and not the icon. A label is prose and will be
 * translated; three screens in the product draw the cog without being
 * settings. An id is chosen once, by the author, and is the address — and
 * the section, for a page that is configuration without saying so in its id.
 */
const isSettings = (entry: Entry) =>
  entry.id === "settings" ||
  entry.id.endsWith("-settings") ||
  entry.id.includes("-settings-") ||
  entry.section === "Settings";

const byOrder = (a: Entry, b: Entry) => (a.order ?? 0) - (b.order ?? 0);

for (const [name, mod] of Object.entries(MODULES)) {
  test(`mod-${name}: its settings are the last thing in its panel`, () => {
    const nav = navOf(mod);
    expect(nav.length, "the module registered no nav at all").toBeGreaterThan(
      0,
    );

    const settings = nav.filter(isSettings);
    if (settings.length === 0) return; // A module may have none to place.

    for (const page of settings) {
      const siblings = nav
        .filter((e) => (e.parent ?? null) === (page.parent ?? null))
        .sort(byOrder);
      // Settings below settings is the arrangement, not the fault: a module
      // with seven configuration screens draws seven rows. What must not
      // appear below one is a page somebody uses.
      const below = siblings
        .slice(siblings.indexOf(page) + 1)
        .filter((e) => !isSettings(e));

      expect(
        below.map((e) => e.label),
        `mod-${name} draws ${below.map((e) => e.label).join(", ")} below ${page.label}`,
      ).toEqual([]);
    }
  });

  test(`mod-${name}: and the heading they sit under is the last heading`, () => {
    const nav = navOf(mod);
    const settings = nav.filter(isSettings).filter((e) => e.section);
    if (settings.length === 0) return;

    for (const page of settings) {
      const siblings = nav
        .filter((e) => (e.parent ?? null) === (page.parent ?? null))
        .sort(byOrder);
      // The headings in the order the panel draws them: first appearance
      // decides, which is how the panel groups a list already sorted.
      const headings: string[] = [];
      for (const sibling of siblings) {
        if (sibling.section && !headings.includes(sibling.section))
          headings.push(sibling.section);
      }

      expect(
        headings[headings.length - 1],
        `mod-${name} runs ${headings.join(" / ")}, and ${page.section} — which holds ${page.label} — is not the last of them`,
      ).toBe(page.section);
    }
  });
}

/**
 * A page with no heading leads the panel — so it had better mean to.
 *
 * The panel puts unsectioned pages first, deliberately: a page nobody has
 * filed should be visible rather than lost among headings, and every
 * module's dashboard relies on it. The trap is that leaving the section off
 * is silent, so the `order` says one thing and the panel does another.
 *
 * It caught two in one afternoon. The CRM's Forms page was numbered after
 * Deals, with a comment saying it sits with the records it feeds, and drew
 * above the "Records" heading. And the till's three screens drew above the
 * Shop's own dashboard on every instance with the plugin installed — a
 * plugin at the top of the product it plugs into.
 */
/*
 * All nine at once, not one at a time, because the defect crosses modules.
 *
 * The till's three screens are registered by `mod-pos` with `parent: "shop"`
 * — a plugin nesting inside the product it plugs into, on purpose. Read
 * alone, `mod-pos` has no headings and nothing to compare against; read
 * beside the Shop, the three of them sat above the Shop's own dashboard.
 * A per-module sweep would have called that clean.
 */
test("a page that leads a panel is numbered as though it leads", () => {
  const nav = Object.values(MODULES).flatMap(navOf);
  const parents = new Set(
    nav.map((e) => e.parent).filter((p): p is string => Boolean(p)),
  );

  for (const parent of parents) {
    const pages = nav.filter((e) => e.parent === parent).sort(byOrder);
    const filed = pages.filter((p) => p.section);
    if (filed.length === 0) continue;

    const firstFiled = filed[0]?.order ?? 0;
    const hoisted = pages.filter(
      (p) => !p.section && (p.order ?? 0) > firstFiled,
    );

    expect(
      hoisted.map((p) => `${p.label} (${p.order})`),
      `under ${parent}, ${hoisted
        .map((p) => p.label)
        .join(
          " and ",
        )} sits below a heading by its number and above every heading on screen — give it a section, or number it before the first one`,
    ).toEqual([]);
  }
});
