import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Two things about the metering screens that only a browser would otherwise
 * catch, read off the source instead.
 *
 * Neither is a question a test can ask by rendering: these screens are a
 * module's, which means the host, a licence and a built bundle before anything
 * draws at all. So the two mistakes worth catching are caught by reading, which
 * is the same bargain the till's layout makes.
 *
 * The first was live for an hour: a tier table nested inside a `Toolbar`. A
 * toolbar is a flex row, so a whole table in one is a table squeezed beside a
 * dropdown — it renders, nothing fails, and it is unusable.
 */
const SOURCE = readFileSync(`${import.meta.dir}/../ui/src/index.tsx`, "utf8");

/** A `<Table>` between a `<Toolbar>` and its close is inside a flex row. */
test("no table is nested inside a toolbar", () => {
  const offenders: string[] = [];
  const lines = SOURCE.split("\n");
  let openedAt = -1;
  let depth = 0;
  for (const [i, line] of lines.entries()) {
    if (/<Toolbar[\s>]/.test(line)) {
      if (depth === 0) openedAt = i + 1;
      depth += 1;
    }
    if (depth > 0 && /<Table[\s>]/.test(line)) {
      offenders.push(
        `a <Table> at line ${i + 1}, inside the <Toolbar> opened at ${openedAt}`,
      );
    }
    if (/<\/Toolbar>/.test(line)) depth = Math.max(0, depth - 1);
  }
  expect(
    offenders,
    `a toolbar is a flex row, so a table inside one is squeezed beside the controls — it renders and it is unusable:\n    ${offenders.join("\n    ")}`,
  ).toEqual([]);
});

/**
 * And every control inside a tier says which tier it belongs to.
 *
 * A tier table is five rows of three identical boxes. Without the tier number
 * in the name, a screen reader reads "Tier price, Tier price, Tier price" and
 * there is no way to tell which one changes the first thousand from the one that
 * changes everything above it — on a screen whose whole job is money.
 */
test("every tier control names its own tier", () => {
  const start = SOURCE.indexOf("function ChargeEditor(");
  const inTierTable = SOURCE.slice(start === -1 ? 0 : start);
  const labels = [...inTierTable.matchAll(/aria-label=\{`([^`]+)`\}/g)].map(
    (m) => m[1] as string,
  );
  /*
   * The ones inside the repeated row, found by the row index they interpolate
   * rather than by the word they start with. The first version of this looked
   * for "Tier …" and missed the remove control, whose name begins with the verb
   * — "Remove tier 1 from API calls" — because a control's accessible name has
   * to start with what a person sees on it.
   */
  const perRow = labels.filter((label) => label.includes("${at + 1}"));
  // Up to, block size, price, and remove: four controls on a row.
  expect(perRow.length).toBeGreaterThanOrEqual(4);
  for (const label of perRow) {
    expect(label).toMatch(/\btiers?\b/i);
  }
});

/**
 * The subscriber record's usage line reads what the server sends.
 *
 * The server sends `quantities`, one per meter, and the screen read a single
 * `quantity` and `unit` that were never there, so it printed "undefined".
 */
test("the usage line reads the counts the server sends", () => {
  expect(SOURCE).toContain("used.quantities");
  expect(SOURCE).not.toMatch(/used\.quantity\b/);
  expect(SOURCE).not.toMatch(/used\.unit\b/);
});
