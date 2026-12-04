import { describe, expect, test } from "bun:test";
import { contrastRatio, readable, themeCss } from "./theme-css";

/**
 * A business's own brand colour, and what happens to it before it becomes
 * text on a page nobody at the business tested.
 *
 * The colour itself is validated to a hex string before it ever reaches here
 * (see manage.test.ts) — what is tested here is what this file does with a
 * value that is a legitimate colour and still unreadable as text: pale, dark,
 * or simply the wrong way round for the background it lands on.
 */
describe("a brand colour that would be unreadable as text", () => {
  test("a pale colour is darkened until it reads on white", () => {
    const pale = "#ffff66";
    expect(contrastRatio(pale, "#ffffff")).toBeLessThan(4.5);
    const fixed = readable(pale, "#ffffff");
    expect(contrastRatio(fixed, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  test("a near-black colour is lightened until it reads on a dark background", () => {
    const dark = "#0a0a0a";
    expect(contrastRatio(dark, "#1b1b1d")).toBeLessThan(4.5);
    const fixed = readable(dark, "#1b1b1d");
    expect(contrastRatio(fixed, "#1b1b1d")).toBeGreaterThanOrEqual(4.5);
  });

  test("a colour that already reads is left exactly as it is", () => {
    // The point is not to redecorate every site — only the ones that would
    // otherwise be unreadable. A colour already clearing the bar keeps a
    // customer's own choice rather than a nearby approximation of it.
    const fine = "#005500";
    expect(contrastRatio(fine, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(readable(fine, "#ffffff")).toBe(fine);
  });

  test("every text-bearing custom property clears AA against its own background, for a spread of colours", () => {
    const bg = { light: "#ffffff", dark: "#1b1b1d" };
    for (const primary of [
      "#ffff00",
      "#000000",
      "#ffffff",
      "#e0e0e0",
      "#111111",
      "#ff69b4",
      "#2e8555",
    ]) {
      const css = themeCss(primary);
      const light = css.slice(
        css.indexOf(":root"),
        css.indexOf('[data-theme="dark"]'),
      );
      const dark = css.slice(css.indexOf('[data-theme="dark"]'));

      const value = (block: string, name: string): string => {
        const m = block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`));
        if (!m?.[1]) throw new Error(`no ${name} in block`);
        return m[1];
      };

      expect(
        contrastRatio(value(light, "doc-primary-dark"), bg.light),
      ).toBeGreaterThanOrEqual(4.49);
      expect(
        contrastRatio(
          value(light, "doc-primary-darker"),
          value(light, "doc-primary-lightest"),
        ),
      ).toBeGreaterThanOrEqual(4.49);
      expect(
        contrastRatio(value(dark, "doc-primary-dark"), bg.dark),
      ).toBeGreaterThanOrEqual(4.49);
      expect(
        contrastRatio(
          value(dark, "doc-primary-darker"),
          value(dark, "doc-primary-lightest"),
        ),
      ).toBeGreaterThanOrEqual(4.49);
    }
  });
});

/**
 * The stylesheet is assembled by string concatenation, and a colour or a font
 * name are the two values a business supplies that land inside it. Neither is
 * meant to reach here unvalidated — manage.ts checks both before they are
 * stored — but this is the last point before either becomes markup, so it is
 * checked again rather than trusted.
 */
describe("what a hostile value cannot do to the stylesheet", () => {
  test("a colour is never used unless it is actually a hex colour", () => {
    const css = themeCss("red; } </style><script>alert(1)</script><style>{");
    expect(css).not.toContain("</style>");
    expect(css).not.toContain("<script>");
    // Falls back to the module's own default rather than producing no theme.
    expect(css).toContain("#2e8555");
  });

  test("a font name outside the safe character set is dropped, not inserted", () => {
    const hostile = "Arial; } .doc-hostile-rule { color: red } /*";
    const css = themeCss("#2e8555", hostile);
    expect(css).not.toContain(hostile);
    expect(css).not.toContain(".doc-hostile-rule");
    // Falls back to the default stack, exactly as if nothing had been set.
    expect(css).toContain("--doc-font: system-ui, -apple-system");
  });

  test("an ordinary font stack is kept, with the default appended as a fallback", () => {
    const css = themeCss("#2e8555", "Georgia, serif");
    expect(css).toContain("--doc-font: Georgia, serif, system-ui");
  });
});
