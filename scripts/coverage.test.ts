import { expect, test } from "bun:test";
import { codeLines, measured, readLcov, whole } from "./coverage";

test("a file nothing loaded counts against the figure at its code lines", () => {
  const loaded = readLcov(
    [
      "SF:a.ts",
      "LF:10",
      "LH:9",
      "end_of_record",
      "SF:b.ts",
      "LF:10",
      "LH:7",
      "end_of_record",
    ].join("\n"),
  );
  expect(loaded.get("b.ts")).toEqual({ found: 10, hit: 7 });
  const figure = whole(loaded, [20]);
  expect(figure.loadedPercent).toBe(80);
  // 16 of 40, not 16 of 20: the unloaded file is all missed.
  expect(figure.percent).toBe(40);
});

test("blank lines and comments are not code", () => {
  const text = [
    "/**",
    " * A comment.",
    " */",
    "",
    "// another",
    "const a = 1; // a trailing note is still code",
    "/* one line */",
    "export { a };",
  ].join("\n");
  expect(codeLines(text)).toBe(2);
});

test("tests, declarations, tool configuration and minified files are not measured", () => {
  expect(measured("apps/web/src/App.tsx")).toBe(true);
  expect(measured("apps/web/public/sw.js")).toBe(true);
  expect(measured("apps/web/scripts/fetch-icons.mjs")).toBe(true);
  expect(measured("apps/web/src/App.dom.test.tsx")).toBe(false);
  expect(measured("packages/db/src/types.d.ts")).toBe(false);
  expect(measured("packages/db/drizzle.config.ts")).toBe(false);
  expect(measured("packages/modules/mod-pos/vite.config.ts")).toBe(false);
  expect(measured("packages/modules/mod-docs/assets/mermaid.min.js")).toBe(
    false,
  );
  expect(measured("README.md")).toBe(false);
});
