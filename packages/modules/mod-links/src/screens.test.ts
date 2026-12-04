import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";

/**
 * The nav and the screens are built into different artefacts.
 *
 * The module's routes are TypeScript the host imports; its screens are a
 * bundle the browser fetches. Nothing checks that a nav entry has anything
 * behind it, so an id that does not match renders a blank panel — which is
 * indistinguishable from a broken one, and is exactly how this module shipped
 * its first commit with three doors onto nothing.
 */
test("every nav entry has a screen behind it", async () => {
  const registered: string[] = [];
  registerForTest(links, undefined, () => true, {
    registerNav: (entry: { id: string; parent?: string }) => {
      // The parent is a heading in the rail, not a page: it is the child
      // entries that open something.
      if (entry.parent) registered.push(entry.id);
    },
  });
  expect(registered.length).toBeGreaterThan(0);

  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const drawn = new Set(
    [...ui.matchAll(/registerScreen\("([^"]+)"/g)].map((m) => m[1] as string),
  );

  expect(registered.filter((id) => !drawn.has(id))).toEqual([]);
});

/**
 * And every screen the bundle registers is asked for by something.
 *
 * The other direction, which catches the tidier mistake: a screen renamed in
 * the bundle and not in the nav is dead code that looks alive.
 */
test("every screen is reachable from the nav", async () => {
  const registered = new Set<string>();
  registerForTest(links, undefined, () => true, {
    registerNav: (entry: { id: string }) => registered.add(entry.id),
  });

  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const drawn = [...ui.matchAll(/registerScreen\("([^"]+)"/g)].map(
    (m) => m[1] as string,
  );

  expect(drawn.filter((id) => !registered.has(id))).toEqual([]);
});

test("every dimension the route groups by is on the picker", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const analytics = await Bun.file(`${import.meta.dir}/analytics.ts`).text();

  /*
   * The route has grouped by region since it was written and the picker
   * offered country and city, so the published claim — break traffic down by
   * country, region and city — was true of the API and false of the product.
   * The one missing was the one that answers "is this working in Ontario or
   * only in Toronto".
   *
   * `link` is deliberately not on the picker: this screen is already scoped
   * to one link or to all of them, and grouping by link inside that would be
   * the same list twice.
   */
  const server = [...analytics.matchAll(/^\s{2}(\w+): clicks\.\w+,$/gm)].map(
    (m) => m[1] as string,
  );
  expect(server.length).toBeGreaterThan(5);

  const offered = new Set(
    [...ui.matchAll(/\["(\w+)", "[^"]+"\],/g)].map((m) => m[1] as string),
  );
  expect(server.filter((d) => d !== "link" && !offered.has(d))).toEqual([]);
});

test("an empty location grouping says what is missing", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

  // Without a proxy header or a geography file every visitor is "unknown",
  // which reads as "nobody came from anywhere". The failure used to be a line
  // in the server log, which is not where the person looking at the empty
  // screen is.
  expect(ui).toContain(
    "geography?: { placed: boolean; fileConfigured: boolean }",
  );
  expect(ui).toContain("No visitor has been placed yet");
  expect(ui).toContain("SENTRELLO_GEOIP_CSV");
});
