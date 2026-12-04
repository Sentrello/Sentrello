/**
 * A zip file, written by hand, streamed as it is written.
 *
 * Downloading a folder has to produce something a person can double-click on
 * any machine they own, and that is a zip. Nothing in the runtime writes one:
 * Bun compresses buffers, not archives. The choice is a dependency for a
 * format that has not changed since 1993, or a hundred lines. This is the
 * hundred lines.
 *
 * Streamed, not buffered: an archive is as big as the folder it packs, and a
 * folder is as big as the customer's disk — holding it in memory lets one
 * download take the instance down for everyone. Each entry's data flows
 * straight from disk to the response; its CRC and size are counted on the way
 * through and written in a data descriptor after the data (flag bit 3), which
 * is the format's own answer to "I don't know the checksum yet". The central
 * directory comes last, as it always does.
 *
 * Entries are **stored**, not deflated. Almost everything a business puts in
 * here is already compressed — PDFs, JPEGs, videos — so deflating them costs
 * processor time on the customer's own small server to save a percent or two.
 * The archive is bigger for a folder of text files; that is the trade, and it
 * is written down so it can be revisited rather than rediscovered.
 *
 * No zip64: offsets and sizes are 32-bit, so the whole archive must stay
 * under 4GiB. The route refuses anything bigger before starting
 * (`maxArchiveBytes`), which is also what keeps "streamed" honest — there is
 * no point streaming an archive the format cannot finish.
 */

/** CRC-32, the one the zip format wants. Table built once on first use. */
let table: Uint32Array | null = null;

function crcTable(): Uint32Array {
  if (table) return table;
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  table = t;
  return t;
}

/** One shot over a buffer, or chunk by chunk with the previous return value. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  const t = crcTable();
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (t[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  /** The path inside the archive, with `/` separators. */
  name: string;
  /** Where the bytes come from. A `Bun.file()` is one of these. */
  data: Blob;
  /** When it was last changed, written into the archive's own clock format. */
  modified?: Date;
}

/** MS-DOS date and time, which is what a zip entry carries. */
function dosStamp(d: Date): { time: number; date: number } {
  return {
    time:
      (d.getHours() << 11) |
      (d.getMinutes() << 5) |
      Math.floor(d.getSeconds() / 2),
    // Years count from 1980, and a file dated before that is a clock problem
    // rather than a file — clamp instead of writing a negative year.
    date:
      (Math.max(0, d.getFullYear() - 1980) << 9) |
      ((d.getMonth() + 1) << 5) |
      d.getDate(),
  };
}

/** Flags on every entry: bit 3 (sizes follow the data) and bit 11 (UTF-8). */
const FLAGS = 0x0808;

/** The archive, produced as the entries are read. */
export function zipStream(entries: ZipEntry[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();

  async function* parts(): AsyncGenerator<Uint8Array> {
    const central: Uint8Array[] = [];
    let offset = 0;

    for (const entry of entries) {
      const name = encoder.encode(entry.name);
      const { time, date } = dosStamp(entry.modified ?? new Date());

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); // local file header
      local.setUint16(4, 20, true); // version needed
      local.setUint16(6, FLAGS, true);
      local.setUint16(8, 0, true); // method: stored
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      // crc and sizes stay zero here; the descriptor after the data has them
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true); // no extra field
      yield new Uint8Array(local.buffer);
      yield name;

      let crc = 0;
      let size = 0;
      const reader = entry.data.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        crc = crc32(value, crc);
        size += value.length;
        yield value;
      }

      const descriptor = new DataView(new ArrayBuffer(16));
      descriptor.setUint32(0, 0x08074b50, true); // data descriptor
      descriptor.setUint32(4, crc, true);
      descriptor.setUint32(8, size, true); // compressed === stored
      descriptor.setUint32(12, size, true);
      yield new Uint8Array(descriptor.buffer);

      const dir = new DataView(new ArrayBuffer(46));
      dir.setUint32(0, 0x02014b50, true); // central directory header
      dir.setUint16(4, 20, true); // version made by
      dir.setUint16(6, 20, true); // version needed
      dir.setUint16(8, FLAGS, true);
      dir.setUint16(10, 0, true);
      dir.setUint16(12, time, true);
      dir.setUint16(14, date, true);
      dir.setUint32(16, crc, true);
      dir.setUint32(20, size, true);
      dir.setUint32(24, size, true);
      dir.setUint16(28, name.length, true);
      dir.setUint16(30, 0, true); // extra
      dir.setUint16(32, 0, true); // comment
      dir.setUint16(34, 0, true); // disk number
      dir.setUint16(36, 0, true); // internal attributes
      dir.setUint32(38, 0, true); // external attributes
      dir.setUint32(42, offset, true);
      central.push(new Uint8Array(dir.buffer), name);

      offset += 30 + name.length + size + 16;
    }

    let centralSize = 0;
    for (const part of central) {
      centralSize += part.length;
      yield part;
    }

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); // end of central directory
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    yield new Uint8Array(end.buffer);
  }

  const it = parts();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await it.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      void it.return(undefined);
    },
  });
}

/**
 * Makes every name in an archive unique, keeping the extension.
 *
 * Two documents in one folder may legitimately be called `scan.pdf`: the
 * database gives them different ids, a zip has only names, and an archive
 * where the second quietly replaces the first hands somebody the wrong
 * certificate.
 */
export function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const lower = name.toLowerCase();
    const count = seen.get(lower) ?? 0;
    seen.set(lower, count + 1);
    if (count === 0) return name;

    const dot = name.lastIndexOf(".");
    return dot > 0
      ? `${name.slice(0, dot)} (${count})${name.slice(dot)}`
      : `${name} (${count})`;
  });
}
