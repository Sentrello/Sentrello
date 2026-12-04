/**
 * Notes, with the formatting people actually use.
 *
 * A note has always been a column of `text`, and it stays one. The formatting
 * is a convention about what is *in* that text — the handful of marks people
 * already type without being asked: `**bold**`, `*italic*`, a line beginning
 * `- `, a line beginning `1. `, and `[a label](https://…)`. Nothing migrates,
 * nothing is rewritten, and every note written before today parses to exactly
 * the words it already held.
 *
 * ## Why there is no HTML anywhere in this file
 *
 * Rich text typed by one person and shown to another is the classic stored
 * cross-site-scripting path, and the usual answer is to render HTML and then
 * sanitise it. This does not produce HTML at all. It produces a small tree of
 * spans and lists, and the screen turns that into React elements — where every
 * piece of text is a text node, escaped by React because that is what React
 * does with text. There is no string of markup for anything to be smuggled
 * into, so there is nothing for a sanitiser to miss.
 *
 * The one place a note can carry something other than words is a link's
 * address, so that is the one thing checked: `safeHref` allows `http`, `https`
 * and `mailto` and nothing else. A `javascript:` link degrades to its own
 * label, which reads as text and does nothing.
 *
 * ## What is deliberately not supported
 *
 * Headings, tables, images, block quotes, code fences, and `_underscores_` as
 * emphasis. The underscores are the interesting omission: a business types
 * `boiler_model_number` into a note often enough that treating `_model_` as
 * italic would quietly eat characters out of notes people had already written.
 * Asterisks are required to be flanked by a boundary for the same reason —
 * `2*3*4` is arithmetic somebody typed, not emphasis.
 */

export interface Span {
  text: string;
  bold?: true;
  italic?: true;
  /** Only ever `http`, `https` or `mailto`. Absent means "this is just text". */
  href?: string;
}

export type Block =
  | { kind: "text"; spans: Span[] }
  | { kind: "bullets"; items: Span[][] }
  | { kind: "numbers"; items: Span[][] };

/**
 * The address a link is allowed to point at, or nothing.
 *
 * Three schemes, matched from the start of the string. Control characters are
 * refused before the match, because they are how `java&#10;script:` gets past a
 * check that only looks at the first few letters.
 */
export function safeHref(raw: string): string | null {
  const url = String(raw ?? "").trim();
  if (!url || url.length > 2000) return null;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

/**
 * A link, then bold, then italic. Order matters: `**x**` must be read as bold
 * before the italic rule gets a look at its first asterisk.
 *
 * The flanking conditions on the emphasis rules — no word character or
 * asterisk immediately outside, no space immediately inside — are what stop
 * `2*3*4` and `a * b * c` from being read as formatting somebody never meant.
 */
const INLINE =
  /\[([^\]\n]{1,200})\]\(((?:[^()\s]|\([^()\s]{0,200}\)){1,2000})\)|(?<![\w*])\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*(?![\w*])|(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g;

const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,3})[.)]\s+(.*)$/;

function spansOf(line: string): Span[] {
  const out: Span[] = [];
  let at = 0;
  const push = (span: Span) => {
    if (span.text !== "") out.push(span);
  };

  for (const m of line.matchAll(INLINE)) {
    push({ text: line.slice(at, m.index) });
    if (m[1] !== undefined) {
      const href = safeHref(m[2] ?? "");
      // An address we will not follow becomes the label and nothing else. The
      // person still reads what they were meant to read; the browser is never
      // handed the scheme.
      push(href ? { text: m[1], href } : { text: m[1] });
    } else if (m[3] !== undefined) {
      push({ text: m[3], bold: true });
    } else if (m[4] !== undefined) {
      push({ text: m[4], italic: true });
    }
    at = (m.index ?? 0) + m[0].length;
  }
  push({ text: line.slice(at) });
  return out;
}

/**
 * One note, as the shape a screen can draw.
 *
 * Consecutive lines make a paragraph and keep their own line breaks; a blank
 * line ends it. Consecutive `- ` lines make one bulleted list, consecutive
 * `1. ` lines one numbered list.
 */
export function noteBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { kind: "bullets" | "numbers"; items: string[] } | null = null;

  const endParagraph = () => {
    if (!paragraph.length) return;
    blocks.push({ kind: "text", spans: spansOf(paragraph.join("\n")) });
    paragraph = [];
  };
  const endList = () => {
    if (!list) return;
    blocks.push({ kind: list.kind, items: list.items.map(spansOf) });
    list = null;
  };
  const item = (kind: "bullets" | "numbers", content: string) => {
    endParagraph();
    if (list?.kind !== kind) {
      endList();
      list = { kind, items: [] };
    }
    list.items.push(content);
  };

  for (const line of String(text ?? "").split(/\r?\n/)) {
    const bullet = BULLET.exec(line);
    if (bullet) {
      item("bullets", bullet[1] ?? "");
      continue;
    }
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      item("numbers", numbered[2] ?? "");
      continue;
    }
    endList();
    if (line.trim() === "") {
      endParagraph();
      continue;
    }
    paragraph.push(line);
  }
  endParagraph();
  endList();
  return blocks;
}

function plainSpans(spans: Span[]): string {
  return spans
    .map((span) => (span.href ? `${span.text} (${span.href})` : span.text))
    .join("");
}

/**
 * The same note where only words fit: an export, a digest, a line under a
 * search result.
 *
 * The formatting reduces rather than leaking. `**Urgent**` becomes Urgent, a
 * `- ` line becomes a bulleted line somebody can read, and a link becomes its
 * label followed by its address in brackets — which is what you would write if
 * you were reading the note out. A note with no formatting in it comes back
 * exactly as it went in, which is the property that matters most: every note
 * written before this existed is a note with no formatting in it.
 */
export function notePlain(text: string): string {
  const lines: string[] = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const bullet = BULLET.exec(line);
    if (bullet) {
      lines.push(`• ${plainSpans(spansOf(bullet[1] ?? ""))}`);
      continue;
    }
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      lines.push(`${numbered[1]}. ${plainSpans(spansOf(numbered[2] ?? ""))}`);
      continue;
    }
    lines.push(plainSpans(spansOf(line)));
  }
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One line of it, for a place with room for one line. */
export function noteSnippet(text: string, length = 140): string {
  const plain = notePlain(text).replace(/\s+/g, " ").trim();
  return plain.length > length ? `${plain.slice(0, length - 1)}…` : plain;
}
