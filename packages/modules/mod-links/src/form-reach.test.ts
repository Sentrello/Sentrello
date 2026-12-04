import { expect, test } from "bun:test";

/**
 * Every setting the server keeps has somewhere to be typed.
 *
 * The routes and the screens are built into different artefacts — the routes
 * are TypeScript the host imports, the screens are a bundle the browser
 * fetches — so a column can be validated, stored, sent on every redirect and
 * described in the design note as **built** while no customer can reach it.
 * That is this project's most reliable bug class, and on 2026-09-27 this one
 * module had seven of them at once: tags could be made and never attached,
 * country targeting had no field although the list printed a "by country"
 * badge for it, two of five campaign parameters had no box, the external id
 * had a column and an index and nothing else, and the three preview fields
 * were stored and served to nobody.
 *
 * So this reads the bundle as source. Crude, and it catches what actually
 * happens: somebody adds a column and a validator next year and stops there.
 * Two-sided on purpose — a key in the payload with nothing bound to it is a
 * field the form sends empty for ever.
 */
const source = () => Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

/** The link form's own text, so a match somewhere else cannot stand in. */
async function linkForm(): Promise<string> {
  const ui = await source();
  const from = ui.indexOf("function LinkForm(");
  const to = ui.indexOf("const INTERVALS", from);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  return ui.slice(from, to);
}

/** What the form sends, and the control that fills it in. */
const TYPED: [field: string, control: string][] = [
  ["utmTerm", "value={draft.utmTerm}"],
  ["utmContent", "value={draft.utmContent}"],
  ["externalId", "value={draft.externalId}"],
  ["previewTitle", "value={draft.previewTitle}"],
  ["previewDescription", "value={draft.previewDescription}"],
  ["previewImageUrl", "value={draft.previewImageUrl}"],
];

test("the link form sends every field it has a box for", async () => {
  const form = await linkForm();
  for (const [field, control] of TYPED) {
    expect(form, `${field} is not sent`).toContain(`${field}: draft.${field}`);
    expect(form, `${field} has nowhere to be typed`).toContain(control);
  }
});

test("tags can be put on a link from the form", async () => {
  const form = await linkForm();
  // The payload, the checkbox that changes it, and the list it is drawn from.
  expect(form).toContain("tagIds,");
  expect(form).toContain("setTagIds(");
  expect(form).toContain("checked={tagIds.includes(tag.id)}");
});

test("a country and a destination can be typed, and go as an object", async () => {
  const form = await linkForm();
  expect(form).toContain("<CountrySelect");
  expect(form).toContain("setPlaces(");
  // `geo` is `{ "GB": "https://…" }` on the server; a list of rows on screen
  // is the only shape somebody can edit, so the form folds it on the way out.
  expect(form).toContain("geo: Object.fromEntries(");
});

test("the list shows tags and narrows by one", async () => {
  const ui = await source();
  const list = ui.slice(
    ui.indexOf("function Links()"),
    ui.indexOf("function LinkForm("),
  );
  expect(list.length).toBeGreaterThan(1000);

  // The chips on the row, resolved from the ids the route returned.
  expect(list).toContain("link.tagIds");
  expect(list).toContain("<TagChip");
  // And the filter, which the server answers rather than the screen.
  expect(list).toContain("state.setFilter({ tagId:");
});

test("a domain's two addresses can be changed after it is claimed", async () => {
  const ui = await source();
  expect(ui).toContain(
    'api(`/api/links/domains/${patch.id}`, {\n        method: "PUT"',
  );
  expect(ui).toContain("<DomainAddresses");
});

test("the form is rebuilt when a second link is opened behind it", async () => {
  /*
   * Found on the way through: the form renders above the list and the list
   * stays on screen, so "edit" on a second row swaps the prop without
   * unmounting anything. Every `useState` initialiser in it runs once, so the
   * boxes kept the first link's destination, tags, countries and campaign
   * while the save posted to the second link's id — one link written over
   * another, quietly, from a screen that looked right.
   */
  const ui = await source();
  expect(ui).toContain('key={editing === "new" ? "new" : editing.id}');
});
