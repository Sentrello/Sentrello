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
    /@media \(max-width: 30rem\) \{\s*\.table-inset \.app-table th,\s*\.table-inset \.app-table td \{\s*padding-right: ([\d.]+)rem;\s*\}\s*\.table-inset \.app-table td:first-child \{\s*overflow-wrap: anywhere;/,
  );
  expect(wide?.[1], "the gap between columns has gone").toBeString();
  expect(narrow?.[1], "no narrow-screen rule closes the columns").toBeString();
  const savedPx = 3 * (Number(wide?.[1]) - Number(narrow?.[1])) * 16;
  expect(savedPx).toBeGreaterThan(18);
});
