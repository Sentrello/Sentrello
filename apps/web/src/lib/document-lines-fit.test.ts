import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A document's lines fit a phone.
 *
 * At 390px a quote's four columns measured 290px inside a 272px card, and
 * the Amount column was cut 18px short. Nothing else would catch the rule
 * being deleted: a stylesheet without it builds and passes, and the loss
 * shows only on a narrow screen. So this reads the stylesheet, and holds the
 * arithmetic: three gaps have to give back more than the 18px that was over.
 */
test("a table that fills its card closes its columns up on a narrow screen", () => {
  const css = readFileSync(join(import.meta.dir, "../index.css"), "utf8");
  const wide = css.match(
    /\n\.app-table th,\n\.app-table td \{\s*padding-right: ([\d.]+)rem/,
  );
  const narrow = css.match(
    /@media \(max-width: 30rem\) \{\s*\.table-inset \.app-table th,\s*\.table-inset \.app-table td \{\s*padding-right: ([\d.]+)rem;\s*\}\s*\.table-inset \.app-table td:first-child \{\s*overflow-wrap: anywhere;\s*\/\*[^*]*\*\/\s*hyphens: auto;/,
  );
  expect(wide?.[1], "the gap between columns has gone").toBeString();
  expect(narrow?.[1], "no narrow-screen rule closes the columns").toBeString();
  const savedPx = 3 * (Number(wide?.[1]) - Number(narrow?.[1])) * 16;
  expect(savedPx).toBeGreaterThan(18);
});

/**
 * And with large amounts on the lines.
 *
 * Closing the gaps was enough for $250.00 and not for $2,094.00: four lines
 * with a unit price of $1,890.00 ran 13px past the same card. A row's
 * figures are as wide as the money is large, so the two middle columns go
 * under the description on a phone. Held two ways: the rule is there, on
 * the screens that draw a document's lines, and a row of large amounts fits
 * the card with them gone and does not with them drawn.
 */
test("a line with large amounts fits a phone, as two columns", () => {
  const css = readFileSync(join(import.meta.dir, "../index.css"), "utf8");
  expect(css).toMatch(
    /\n\.line-sum \{\s*display: none;\s*\}\s*@media \(max-width: 30rem\) \{\s*\.document-lines \.app-table th:nth-child\(2\),\s*\.document-lines \.app-table td:nth-child\(2\),\s*\.document-lines \.app-table th:nth-child\(3\),\s*\.document-lines \.app-table td:nth-child\(3\) \{\s*display: none;\s*\}\s*\.document-lines \.line-sum \{\s*display: block;\s*\}\s*\}/,
  );
  for (const screen of ["quote-detail.tsx", "invoice-detail.tsx"]) {
    const source = readFileSync(
      join(import.meta.dir, "../routes", screen),
      "utf8",
    );
    expect(source).toContain(
      '<Card className="table-inset document-lines p-0">',
    );
    expect(source).toContain('<span className="line-sum text-xs"');
  }

  // The card at 390px, the cells' own padding, and figures at the width the
  // fresh-server walk measured: about 7.4px a character at 14px.
  const card = 272;
  const gap = 0.625 * 16;
  const edge = 16;
  const chars = (text: string) => Math.ceil(text.length * 7.4);
  const row = ["Description", "6 hours", "$1,890.00", "$2,094.00"];
  const four =
    edge + row.reduce((px, cell) => px + chars(cell), 0) + 3 * gap + edge;
  expect(four).toBeGreaterThan(card);
  // Two columns, and a figure in the millions still leaves the heading whole.
  const two = edge + chars("Description") + gap + chars("$1,234,567.00") + edge;
  expect(two).toBeLessThanOrEqual(card);
});
