import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

/**
 * Where a visitor is, worked out on this machine and nowhere else.
 *
 * Three sources, in order, and the order is the whole design:
 *
 *  1. **A header a reverse proxy already set.** Cloudflare and most CDNs put
 *     the country on every request. It saw the address anyway, and reading
 *     what it already decided costs nothing.
 *  2. **A database file the business supplies.** Ranges in memory, a binary
 *     search per click. Offline, so a visitor's address never leaves the
 *     instance.
 *  3. **Nothing.** An honest unknown, which is a real answer.
 *
 * **There is deliberately no fourth.** Asking a geolocation service where a
 * visitor lives would send every visitor's address to a third party on every
 * click — which is exactly what a business pays a self-hosted product not to
 * do, and would do it silently on their behalf.
 *
 * The file is not shipped with this module. The good ones are licensed, some
 * of them in ways that do not survive being redistributed inside a commercial
 * bundle, and a stale copy in a release is worse than none. A business points
 * `SENTRELLO_GEOIP_CSV` at one they downloaded and it is read at startup.
 *
 * The format is what every free provider publishes:
 * `start_ip,end_ip,country_code` — optionally with region and city after it.
 */

interface Range {
  start: bigint;
  end: bigint;
  country: string;
  region: string | null;
  city: string | null;
}

let ranges: Range[] | null = null;
let loadedFrom: { path: string; mtimeMs: number } | null = null;

/**
 * The database, read once and kept.
 *
 * Reloaded when the file changes, so a business that updates it monthly does
 * not have to restart the instance — checked by modification time, which is
 * one stat call and not a re-parse.
 */
function database(): Range[] {
  const path = process.env.SENTRELLO_GEOIP_CSV;
  if (!path) return [];

  // Opened once, and both questions asked of what was opened: the file whose
  // time is read is then the file that is parsed, whatever replaces it at
  // that path in between.
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    // Named once rather than on every click: a missing file is a
    // configuration mistake, and a log line per visitor is a disk full.
    if (loadedFrom?.path !== path) {
      console.error(
        `[links] no geo database at ${path}; locations are unknown`,
      );
      loadedFrom = { path, mtimeMs: 0 };
      ranges = [];
    }
    return [];
  }

  try {
    const { mtimeMs } = fstatSync(fd);
    if (ranges && loadedFrom?.path === path && loadedFrom.mtimeMs === mtimeMs) {
      return ranges;
    }

    ranges = parse(readFileSync(fd, "utf8"));
    loadedFrom = { path, mtimeMs };
    console.log(`[links] geo database loaded: ${ranges.length} ranges`);
    return ranges;
  } finally {
    closeSync(fd);
  }
}

/** Rows into ranges, sorted, so a lookup is a binary search. */
export function parse(csv: string): Range[] {
  const out: Range[] = [];
  for (const line of csv.split("\n")) {
    const row = line.trim();
    if (!row || row.startsWith("#")) continue;
    const parts = row
      .split(",")
      .map((cell) => cell.trim().replace(/^"|"$/g, ""));
    const [start, end, country, region, city] = parts;
    if (!start || !end || !country) continue;

    const from = toNumber(start);
    const to = toNumber(end);
    if (from === null || to === null || to < from) continue;
    if (!/^[A-Za-z]{2}$/.test(country)) continue;

    out.push({
      start: from,
      end: to,
      country: country.toUpperCase(),
      region: region || null,
      city: city || null,
    });
  }
  return out.sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : 0,
  );
}

/**
 * An address as one number, v4 and v6 alike.
 *
 * A single ordered space for both, with v4 mapped into the v6 range the way
 * the address family itself does it. One sorted list and one search rather
 * than two of everything.
 */
export function toNumber(ip: string): bigint | null {
  const value = ip.trim();
  if (!value) return null;

  if (value.includes(":")) {
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped?.[1]) return toNumber(mapped[1]);
    return fromV6(value);
  }

  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let total = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    total = (total << 8n) | BigInt(octet);
  }
  // Into the v4-mapped v6 range, so both families share one ordering.
  return total + 0xffff00000000n;
}

function fromV6(value: string): bigint | null {
  const halves = value.split("::");
  if (halves.length > 2) return null;

  const read = (group: string): bigint[] | null => {
    if (!group) return [];
    const out: bigint[] = [];
    for (const piece of group.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      out.push(BigInt(Number.parseInt(piece, 16)));
    }
    return out;
  };

  const head = read(halves[0] ?? "");
  const tail = halves.length === 2 ? read(halves[1] ?? "") : [];
  if (!head || !tail) return null;
  if (halves.length === 1 && head.length !== 8) return null;
  if (head.length + tail.length > 8) return null;

  const groups = [
    ...head,
    ...Array(8 - head.length - tail.length).fill(0n),
    ...tail,
  ];
  let total = 0n;
  for (const group of groups) total = (total << 16n) | group;
  return total;
}

export interface Place {
  country: string | null;
  region: string | null;
  city: string | null;
}

const NOWHERE: Place = { country: null, region: null, city: null };

/**
 * Where the address is, according to whatever is available on this machine.
 *
 * Returns nothing rather than guessing. A private address — a visitor on the
 * same network as the instance, or a proxy that forgot to forward — is not a
 * place, and putting one in a report as a country would be a lie a business
 * cannot see through.
 */
export function locate(ip: string | null): Place {
  if (!ip) return NOWHERE;
  const value = toNumber(ip);
  if (value === null || isPrivate(ip)) return NOWHERE;

  const table = database();
  if (table.length === 0) return NOWHERE;

  let low = 0;
  let high = table.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = table[middle];
    if (!range) break;
    if (value < range.start) high = middle - 1;
    else if (value > range.end) low = middle + 1;
    else {
      return {
        country: range.country,
        region: range.region,
        city: range.city,
      };
    }
  }
  return NOWHERE;
}

/**
 * Addresses that are not on the internet.
 *
 * Everything reserved for private networks, loopback, link-local and the
 * carrier-grade range. A visitor arriving from one of these is on the same
 * network as the instance, or behind a proxy that did not forward the real
 * address — either way there is no country to report.
 */
export function isPrivate(ip: string): boolean {
  const value = ip.trim().toLowerCase();
  if (value === "::1" || value === "127.0.0.1") return true;
  if (
    value.startsWith("fe80:") ||
    value.startsWith("fc") ||
    value.startsWith("fd")
  ) {
    return true;
  }

  const v4 = value.replace(/^::ffff:/, "");
  const parts = v4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)))
    return false;
  const [a = 0, b = 0] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  // Carrier-grade NAT: a real visitor, but not one whose address means
  // anything about where they are.
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}
