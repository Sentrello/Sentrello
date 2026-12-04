/**
 * The bytes a thermal printer understands, and nothing above them.
 *
 * `renderReceiptText` already produces the document: forty columns of plain
 * text, which is an 80mm roll at the ordinary font. It ends with the line
 * "the transport it travels over is the next block's problem", and this is
 * that block. Nothing here knows what a receipt is, what a chit is, or what a
 * sale is — it takes text and gives back bytes.
 *
 * **Why no library.** Every printer worth supporting speaks ESC/POS, and the
 * part of it a till needs is six constants: wake up, pick a code page, write,
 * feed the paper clear of the cutter, cut, and kick the drawer. A dependency
 * to hold six constants is a dependency to audit, pin and eventually replace,
 * and the ones on offer are built around a serial-port library we do not use.
 * The constants are from the command set itself, so they cannot drift.
 *
 * **Why the server sends them.** A printer on a counter has an IP address on
 * the shop's network and listens on port 9100, and a browser cannot open a
 * socket. The printer's own HTTP interface is plain http, so a page served
 * over https cannot reach it either — that is mixed content and every browser
 * blocks it. What is left is the server, which means **the printer has to be
 * reachable from wherever Sentrello runs.** On a self-hosted install, which is
 * what this product is, the server is usually on the same network as the till.
 * On a rented server off-site it is not, and there is no trick that fixes
 * that: it needs something small running in the shop. Said plainly in the
 * manual rather than discovered by somebody with a printer and no printout.
 */

/** Wake up and forget whatever the last job left set. */
const INIT = [0x1b, 0x40];
/**
 * Code page 16, which Epson calls WPC1252.
 *
 * The default is CP437, an American page from 1981 with no £ and no €. Three
 * of our four markets need one of those, so the page is chosen rather than
 * inherited: a receipt that prints `Â£4.20` is a receipt somebody photographs
 * and sends to support.
 */
const CODE_PAGE = [0x1b, 0x74, 16];
/** Feed the last line clear of the cutter, which sits above the print head. */
const FEED = [0x1b, 0x64, 4];
/** Partial cut, leaving the tab a hand tears off. */
const CUT = [0x1d, 0x56, 66, 0];

/**
 * The drawer, which is plugged into the printer rather than into anything of
 * ours.
 *
 * A cash drawer has a solenoid and a phone-style plug, and the plug goes in
 * the back of the receipt printer. So "open the drawer" is a print job with no
 * paper: pin 2 or pin 5, on for t1, off for t2, in units of 2ms. 50ms on is
 * the figure every manufacturer's own documentation uses — long enough to
 * throw the latch, short enough not to cook the coil if something sends it
 * twice.
 *
 * Pin 2 is the near-universal wiring. Pin 5 exists because a counter with two
 * drawers on one printer puts the second one there, so it is a setting rather
 * than a constant.
 */
export function drawerKick(pin: 2 | 5 = 2): Uint8Array {
  return new Uint8Array([0x1b, 0x70, pin === 5 ? 1 : 0, 25, 25]);
}

/**
 * Text in the page the printer was just told to use.
 *
 * Straight ASCII below 0x80 and straight Latin-1 above 0x9f, because WPC1252
 * agrees with both there. The gap between them is the handful of characters
 * Windows put where Latin-1 has control codes, and the ones that actually turn
 * up in our own output are the currency symbol and the quotes and dashes a
 * copywriter's keyboard produces.
 *
 * Anything else is stripped to its base letter — `ł` to `l` — and only then
 * given up on as `?`. A name that prints without its accent is legible; a name
 * that prints as four question marks is a complaint.
 */
const WINDOWS_EXTRAS: Record<string, number> = {
  "€": 0x80,
  ƒ: 0x83,
  "†": 0x86,
  "‡": 0x87,
  ˆ: 0x88,
  Š: 0x8a,
  "‹": 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  "˜": 0x98,
  š: 0x9a,
  "›": 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
  "‚": 0x82,
  "„": 0x84,
  "…": 0x85,
  "‰": 0x89,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "™": 0x99,
};

const STRUCK: Record<string, string> = {
  Ł: "L",
  ł: "l",
  Đ: "D",
  đ: "d",
  Ħ: "H",
  ħ: "h",
  Ŧ: "T",
  ŧ: "t",
  Ɨ: "I",
  ɨ: "i",
};

export function encodeText(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text.replace(/\r\n|\r/g, "\n")) {
    const code = char.codePointAt(0) ?? 0x3f;
    if (code === 0x0a) {
      out.push(0x0a);
      continue;
    }
    if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) {
      out.push(code);
      continue;
    }
    const windows = WINDOWS_EXTRAS[char];
    if (windows !== undefined) {
      out.push(windows);
      continue;
    }
    /*
     * A letter with a stroke through it does not come apart.
     *
     * `Ł` is one code point and always has been — there is no combining
     * mark to strip, so the accent-removal below leaves it exactly as it was
     * and it prints as `?`. Polish and Croatian names are ordinary in our
     * markets, and `Lódz` is a name somebody recognises on a receipt.
     */
    const struck = STRUCK[char];
    if (struck) {
      out.push(struck.charCodeAt(0));
      continue;
    }
    const bare = char.normalize("NFD").replace(/\p{M}/gu, "");
    if (bare.length === 1) {
      const point = bare.codePointAt(0) ?? 0x3f;
      out.push(point < 0x80 ? point : 0x3f);
      continue;
    }
    // A ligature or a CJK character: one printable mark rather than nothing,
    // and never a multi-byte sequence the printer would draw as mojibake.
    out.push(0x3f);
  }
  return new Uint8Array(out);
}

export interface PrintJob {
  /** The document, already laid out in forty columns. */
  text: string;
  /** Cut the paper at the end. A chit is cut; a drawer-only job has no paper. */
  cut?: boolean;
  /** Kick the drawer on this pin once the paper is out. */
  kick?: 2 | 5 | null;
}

/** One job, start to finish, as the printer wants it. */
export function escpos(job: PrintJob): Uint8Array {
  const parts: Uint8Array[] = [
    new Uint8Array(INIT),
    new Uint8Array(CODE_PAGE),
    encodeText(job.text.endsWith("\n") ? job.text : `${job.text}\n`),
  ];
  if (job.cut !== false) {
    parts.push(new Uint8Array(FEED), new Uint8Array(CUT));
  }
  if (job.kick) parts.push(drawerKick(job.kick));

  const total = parts.reduce((n, p) => n + p.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
