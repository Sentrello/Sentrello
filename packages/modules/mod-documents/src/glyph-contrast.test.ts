import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Every file-type glyph is readable by somebody who needs the contrast.
 *
 * The file tiles draw a letter — PDF, IMG, ZIP — in a tinted square. For as
 * long as the letter was drawn in the SAME colour as its 18% wash, all eight
 * failed WCAG AA: from 1.75:1 for the archive green to 3.80:1 for the text
 * slate, against a threshold of 4.5.
 *
 * An end-to-end walk found it on 2026-10-01 and could only see ONE of them —
 * axe reported the text tile alone, because the seed fixture files one text
 * document and nothing else. The other seven were failing identically with
 * nothing on screen to prove it. That is the lesson worth keeping: a visual
 * guard sees what the fixture puts in front of it, and arithmetic sees the
 * whole table.
 *
 * So this is arithmetic. It reads the tints out of the component and computes
 * the ratio rather than rendering anything, which means a ninth kind added in
 * a hurry is checked the moment it is written — including the kinds no fixture
 * has ever seeded.
 */

const SOURCE = readFileSync(`${import.meta.dir}/../ui/src/index.tsx`, "utf8");

/** The panel a tile sits on. The wash is laid over this. */
const SURFACE = "#ffffff";
/** What `background: color-mix(in srgb, TINT 18%, transparent)` resolves to. */
const WASH = 0.18;
/** What `INK` does to the tint before the glyph is drawn with it. */
const INK = 0.6;

const channels = (hex: string): [number, number, number] => {
  const h = hex.replace("#", "");
  return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
};

const mix = (fg: string, bg: string, pct: number): string =>
  `#${channels(fg)
    .map((f, i) =>
      Math.round(f * pct + (channels(bg)[i] as number) * (1 - pct))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

const luminance = (hex: string): number => {
  const [r, g, b] = channels(hex).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
};

/** Every tint the component can draw a tile with, including the folder's. */
function tints(): { kind: string; tint: string }[] {
  const found: { kind: string; tint: string }[] = [];
  for (const m of SOURCE.matchAll(
    /(\w+):\s*\{\s*text:\s*"[^"]*",\s*tint:\s*"(#[0-9a-fA-F]{6})"\s*\}/g,
  )) {
    found.push({ kind: m[1] as string, tint: m[2] as string });
  }
  const folder = SOURCE.match(/FOLDER_TINT\s*=\s*"(#[0-9a-fA-F]{6})"/);
  if (folder) found.push({ kind: "folder", tint: folder[1] as string });
  return found;
}

test("the glyph table was found, so this checks something", () => {
  // A regex that matched nothing would pass every assertion below it.
  expect(tints().length).toBeGreaterThanOrEqual(7);
});

test("the component darkens the tint before drawing with it", () => {
  // The fix, pinned: if the ink ever goes back to the raw tint, the
  // arithmetic below would be measuring a rule the component stopped keeping.
  expect(SOURCE).toContain("color-mix(in srgb, ${tint} 60%, black)");
  expect(SOURCE).not.toContain("color: g?.tint,");
});

test("every file glyph clears WCAG AA against its own wash", () => {
  const failures: string[] = [];
  for (const { kind, tint } of tints()) {
    const background = mix(tint, SURFACE, WASH);
    const ink = mix(tint, "#000000", INK);
    const ratio = contrast(ink, background);
    if (ratio < 4.5) {
      failures.push(
        `${kind}: ${ink} on ${background} is ${ratio.toFixed(2)}:1, needs 4.5`,
      );
    }
  }
  expect(failures, failures.join("\n")).toEqual([]);
});

test("the raw tint would not have passed, so the darkening is load-bearing", () => {
  // Without this, a future change making INK a no-op would leave the test
  // above passing for the wrong reason.
  const raw = tints().filter(
    ({ tint }) => contrast(tint, mix(tint, SURFACE, WASH)) < 4.5,
  );
  expect(raw.length).toBeGreaterThan(0);
});
