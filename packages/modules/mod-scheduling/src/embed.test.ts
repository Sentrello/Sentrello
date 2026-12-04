import { expect, test } from "bun:test";
import { EMBED_ATTRIBUTES, EMBED_SCRIPT, frameAncestors } from "./embed";

test("the script reads every attribute the pasted code sets", () => {
  // The panel that writes the snippet is compiled in another bundle and
  // cannot import from here. This is what holds the two ends together.
  for (const attribute of EMBED_ATTRIBUTES) {
    expect(EMBED_SCRIPT).toContain(`"${attribute}"`);
  }
});

test("an instance with no allowed websites may be framed only by itself", () => {
  expect(frameAncestors([])).toBe("frame-ancestors 'self'");
});

test("a bare host is allowed over either scheme", () => {
  const header = frameAncestors(["acme.com"]);
  expect(header).toContain("https://acme.com");
  expect(header).toContain("http://acme.com");
});

test("a full origin is taken as written, not widened", () => {
  const header = frameAncestors(["https://acme.com/contact"]);
  expect(header).toBe("frame-ancestors 'self' https://acme.com");
  expect(header).not.toContain("http://acme.com ");
});

test("a wildcard host stays a wildcard", () => {
  expect(frameAncestors(["*.acme.com"])).toContain("https://*.acme.com");
});

test("something unparseable is left out rather than widening the header", () => {
  expect(frameAncestors(["https://", "  ", ""])).toBe("frame-ancestors 'self'");
});

/**
 * The label colour the script picks, run rather than reimplemented.
 *
 * `ink` lives inside the script string because it has to — it runs on
 * somebody else's page — so it is lifted back out and evaluated here with a
 * stubbed `getComputedStyle`. Rewriting the rule in the test would be a test
 * that stays green while the thing customers paste in goes wrong.
 */
function ink(r: number, g: number, b: number): string {
  const from = EMBED_SCRIPT.indexOf("function ink(el)");
  const to = EMBED_SCRIPT.indexOf("var button = document.createElement");
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  const build = new Function(
    "getComputedStyle",
    `${EMBED_SCRIPT.slice(from, to)} return ink;`,
  ) as (computed: unknown) => (element: unknown) => string;
  return build(() => ({ backgroundColor: `rgb(${r}, ${g}, ${b})` }))({});
}

/** WCAG relative luminance, written independently of the thing under test. */
function luminance([r, g, b]: [number, number, number]): number {
  const linear = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

type Rgb = [number, number, number];

function ratio(a: Rgb, b: Rgb): number {
  const one = luminance(a) + 0.05;
  const two = luminance(b) + 0.05;
  return one > two ? one / two : two / one;
}

test("the button's label reads on the colour, whatever colour was pasted in", () => {
  // The site owner types this into their own page and nobody here ever sees
  // the result. It was always white, so a pale brand colour gave white on
  // pale on a button the general public is asked to press. Black and white
  // are chosen between because, at the crossover, one of the two always
  // clears 4.5:1 — the bar for the label's 15px semibold, which is not large
  // text — and no third choice is needed to guarantee that.
  const worst: { colour: Rgb; ratio: number }[] = [];
  for (let r = 0; r < 256; r += 17) {
    for (let g = 0; g < 256; g += 17) {
      for (let b = 0; b < 256; b += 17) {
        const picked: Rgb =
          ink(r, g, b) === "#000" ? [0, 0, 0] : [255, 255, 255];
        const got = ratio(picked, [r, g, b]);
        if (got < 4.5) worst.push({ colour: [r, g, b], ratio: got });
      }
    }
  }
  expect(worst).toEqual([]);
});

test("the default keeps the white label it has always had", () => {
  // 4.70:1 on #2a807b. Changing the picker must not quietly restyle every
  // booking button already pasted into a website.
  expect(ink(0x2a, 0x80, 0x7b)).toBe("#fff");
});

test("a pale brand colour gets a dark label instead of an unreadable one", () => {
  expect(ink(0xff, 0xd9, 0x4a)).toBe("#000");
});
