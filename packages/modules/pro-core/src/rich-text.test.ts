import { expect, test } from "bun:test";
import { noteBlocks, notePlain, noteSnippet, safeHref } from "./rich-text";

/**
 * Notes, with formatting, and the three promises that formatting has to keep.
 *
 * 1. **What somebody typed comes back as what they meant.** Bold, italics,
 *    both kinds of list, and a link.
 * 2. **Nothing hostile survives the trip.** There is no HTML produced anywhere
 *    in this feature, so the only thing a note can carry besides words is a
 *    link's address — which is checked here against the payloads people
 *    actually try.
 * 3. **A note written before any of this existed is untouched.** Not migrated,
 *    not rewritten, not mangled by a rule it was never written against. That
 *    is the property that would lose somebody's words, so it is the one
 *    tested hardest.
 */

test("the formatting somebody actually types, read back", () => {
  const blocks = noteBlocks(
    [
      "Rang **Ruth** about the *new* boiler.",
      "",
      "- Quote sent",
      "- Deposit taken",
      "",
      "1. Order the part",
      "2. Book the fitter",
      "",
      "Spec: [the sheet](https://example.test/spec)",
    ].join("\n"),
  );

  expect(blocks).toEqual([
    {
      kind: "text",
      spans: [
        { text: "Rang " },
        { text: "Ruth", bold: true },
        { text: " about the " },
        { text: "new", italic: true },
        { text: " boiler." },
      ],
    },
    {
      kind: "bullets",
      items: [[{ text: "Quote sent" }], [{ text: "Deposit taken" }]],
    },
    {
      kind: "numbers",
      items: [[{ text: "Order the part" }], [{ text: "Book the fitter" }]],
    },
    {
      kind: "text",
      spans: [
        { text: "Spec: " },
        { text: "the sheet", href: "https://example.test/spec" },
      ],
    },
  ]);
});

test("a plain note is left exactly as it was written", () => {
  const written =
    "Rang Ruth about the boiler.\nShe will call back Friday — ask about the 2*3 discount.\n\nSerial boiler_model_number 44.";

  // Unchanged as words, which is what an export, a digest or a search result
  // shows. No migration ever runs over these rows; this is the whole of the
  // compatibility story.
  expect(notePlain(written)).toBe(written);

  // And nothing in it was mistaken for a mark. `2*3` is arithmetic somebody
  // typed and `boiler_model_number` is a part number; both used to be exactly
  // what a naive emphasis rule eats.
  const blocks = noteBlocks(written);
  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toEqual({
    kind: "text",
    spans: [
      {
        text: "Rang Ruth about the boiler.\nShe will call back Friday — ask about the 2*3 discount.",
      },
    ],
  });
});

test("a hostile note is inert", () => {
  const nasty = [
    "<script>alert(document.cookie)</script>",
    "<img src=x onerror=alert(1)>",
    "[press me](javascript:alert(1))",
    "[or me](JaVaScRiPt:alert(1))",
    "[or this](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "[and this](vbscript:msgbox(1))",
  ].join("\n");

  const blocks = noteBlocks(nasty);
  const spans = blocks.flatMap((block) =>
    block.kind === "text" ? block.spans : block.items.flat(),
  );

  // Not one of them produced a link. A scheme we will not follow degrades to
  // the label, which reads as the words somebody typed and does nothing.
  expect(spans.some((span) => span.href !== undefined)).toBe(false);
  expect(spans.map((span) => span.text)).toContain("press me");

  // The markup is still present — as text, in a text node, which React writes
  // out escaped. It is never markup, because this feature never produces any.
  const all = JSON.stringify(blocks);
  expect(all).toContain("<script>alert(document.cookie)</script>");

  // And directly, because the allow-list is the whole of the defence.
  expect(safeHref("javascript:alert(1)")).toBeNull();
  expect(safeHref("  jav\tascript:alert(1)")).toBeNull();
  expect(safeHref("data:text/html,<script>")).toBeNull();
  expect(safeHref("https://example.test/x?a=1&b=2")).toBe(
    "https://example.test/x?a=1&b=2",
  );
  expect(safeHref("mailto:ruth@example.test")).toBe("mailto:ruth@example.test");
});

test("formatting reduces to something readable rather than leaking markers", () => {
  const written = [
    "**Urgent** — the *second* visit.",
    "",
    "- Take the [spec sheet](https://example.test/spec)",
    "2. Invoice after",
  ].join("\n");

  expect(notePlain(written)).toBe(
    [
      "Urgent — the second visit.",
      "",
      "• Take the spec sheet (https://example.test/spec)",
      "2. Invoice after",
    ].join("\n"),
  );

  // One line, for a place with room for one line — the line under a search
  // result, which is somebody else's screen.
  expect(noteSnippet(written, 40)).toBe(
    "Urgent — the second visit. • Take the s…",
  );
  expect(noteSnippet(written)).not.toContain("**");
  expect(noteSnippet(written)).not.toContain("](");
});

test("an empty or absent note is nothing, not a crash", () => {
  expect(noteBlocks("")).toEqual([]);
  expect(noteBlocks("   \n\n  ")).toEqual([]);
  expect(notePlain("")).toBe("");
  expect(noteSnippet("")).toBe("");
});
