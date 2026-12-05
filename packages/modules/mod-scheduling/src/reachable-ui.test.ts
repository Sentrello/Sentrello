import { expect, test } from "bun:test";

/**
 * Every setting the route accepts is a setting a screen can set.
 *
 * This module's own instance of the project's commonest bug. `horizonDays` has
 * been on the settings row since the module was written, is described there as
 * how far ahead the public page will offer, and reached no screen — which did not
 * matter while nothing read it either. The day it started bounding every public
 * booking page it became a setting that decides what customers are offered and
 * that nobody could change.
 *
 * Measured rather than listed: the field names are read out of the route's own
 * update, so a setting added tomorrow is covered without anybody remembering to
 * add it here. A list of remembered names passes for ever — see the platform's
 * `guard-by-measuring-not-listing` lesson, which is the same mistake in a
 * different file.
 *
 * The routes and the screen build into different artefacts, so this reads the
 * screen as text, the way the Newsletter's own version does. Crude, and it
 * catches what actually happens: somebody adds the column, wires the route, and
 * stops.
 */
const source = (path: string) => Bun.file(`${import.meta.dir}/${path}`).text();

/** The body fields the settings PUT reads, from the update it performs. */
async function accepted(): Promise<string[]> {
  const routes = await source("index.ts");
  /*
   * Anchored on the update rather than on the path.
   *
   * The path appears twice — the GET that reads the settings and the PUT that
   * writes them — and anchoring on it found the GET, whose body has no `body.x`
   * in it at all. The sweep read nothing and the floor below is what said so.
   */
  const at = routes.indexOf(".update(schedulingSettings)");
  expect(
    at,
    "nothing updates the settings row in this file any more",
  ).toBeGreaterThan(0);
  const update = routes.slice(at, routes.indexOf(".where(", at));
  // `counts.x` and `lists.x` are body fields read and checked before the update.
  const names = [
    ...update.matchAll(/(?:body|counts|lists)\.([A-Za-z][A-Za-z0-9]*)/g),
  ].map(([, name]) => name as string);
  return [...new Set(names)];
}

test("the settings screen can set everything the settings route takes", async () => {
  const fields = await accepted();
  // So a sweep that read nothing cannot pass as a clean one.
  expect(fields.length).toBeGreaterThan(5);

  /*
   * Evidence of a control, not of a type.
   *
   * The first version of this looked for `${name}:` anywhere in the screen and
   * passed with the field's input removed — because the name is still in the
   * screen's own TypeScript interface for the settings it displays. A declaration
   * is not an input. What makes a setting settable is a `setPatch` that names it,
   * so that is all this reads.
   */
  const screen = await source("../ui/src/index.tsx");
  const sets = [...screen.matchAll(/setPatch\(\{[\s\S]{0,400}?\}\)/g)]
    .map(([snippet]) => snippet)
    .join("\n");
  expect(sets.length, "no setPatch call was found at all").toBeGreaterThan(100);

  const unreachable = fields.filter((name) => !sets.includes(`${name}:`));
  expect(unreachable).toEqual([]);
});

/**
 * Every field the service route takes, the service editor can set.
 *
 * `active` was in the route's list and every public route read it, and no
 * screen set it: the only way to stop offering a service was to delete it,
 * which a service with bookings refuses. Read out of the route's own list, as
 * above, so the next field added there is covered too.
 */
test("the service editor can set everything the service route takes", async () => {
  const routes = await source("index.ts");
  // The fields the edit reads, from the reader both service routes share.
  const at = routes.indexOf("function serviceFieldsFrom(");
  expect(at, "the service fields reader has moved").toBeGreaterThan(0);
  const list = routes.slice(at, routes.indexOf("for (const [field, read]", at));
  const fields = [...list.matchAll(/^\s+([A-Za-z]+): /gm)].map(
    ([, name]) => name as string,
  );
  expect(fields.length).toBeGreaterThan(10);

  const screen = await source("../ui/src/index.tsx");
  const editor = screen.slice(
    screen.indexOf("function ServiceEditor("),
    screen.indexOf("function Services()"),
  );
  // A key written into a patch or the save, or a prop handed to a control.
  const unreachable = fields.filter(
    (name) =>
      !new RegExp(`\\b${name}:`).test(editor) &&
      !new RegExp(`\\b${name}=\\{`).test(editor),
  );
  expect(unreachable).toEqual([]);
});
