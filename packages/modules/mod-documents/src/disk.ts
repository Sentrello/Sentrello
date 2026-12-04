import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { filesRoot } from "./storage";

/**
 * How full the disk under the file store is.
 *
 * A self-hosted instance keeps the file store, the database, the job queue
 * and the operating system on one disk, and this module is the one that can
 * grow without bound. A full disk does not degrade gracefully — it takes the
 * whole instance down, accounting included — so uploads stop while there is
 * still room left for everything else to keep working.
 *
 * The filesystem itself is asked, not the database: the database knows what
 * this module wrote, and nothing about the OS, the logs, or anybody else's
 * files — and the shared disk is the thing being protected. In a container a
 * bind-mounted files directory reports the host filesystem it lives on,
 * which is exactly the figure that matters.
 */

export interface DiskReading {
  /** Total blocks on the filesystem. */
  blocks: number;
  /** Blocks free in total, including any reserved for root. */
  bfree: number;
  /** Blocks a non-root writer could actually use. */
  bavail: number;
}

export interface DiskState {
  /** As `df` would put it: used ÷ (used + available), to one decimal. */
  usedPercent: number;
  /** Uploads are refused from here. */
  fullAtPercent: number;
  /** The screens start warning from here. */
  warnAtPercent: number;
  state: "ok" | "nearly-full" | "full";
}

/**
 * Where uploads stop. `SENTRELLO_STORAGE_FULL_PERCENT` overrides the default
 * of 90 — an operator with a 20TB volume may reasonably not want the last
 * two terabytes held back. Kept between 50 and 99: below that the guard
 * would refuse a healthy disk, and 100 is the failure it exists to prevent.
 */
export function fullAtPercent(): number {
  const set = Number(process.env.SENTRELLO_STORAGE_FULL_PERCENT);
  if (Number.isFinite(set) && set >= 50 && set <= 99) return set;
  return 90;
}

type ReadDisk = (path: string) => Promise<DiskReading>;

/**
 * The files directory may not exist until the first upload creates it, so
 * the nearest ancestor that does exist answers for it — it is on the same
 * filesystem the writes will land on.
 */
async function readReal(path: string): Promise<DiskReading> {
  for (let at = path; ; at = dirname(at)) {
    try {
      return await statfs(at);
    } catch (error) {
      if (at === dirname(at)) throw error;
    }
  }
}

let readDisk: ReadDisk = readReal;
let cached: { at: number; usedPercent: number | null } | null = null;

/**
 * One statfs call answers for everyone for a few seconds — cheap as the
 * syscall is, an instance mid-backup serving previews should not make it
 * per request, and disks do not swing meaningfully inside fifteen seconds.
 */
const CACHE_MS = 15_000;

/**
 * Null means the filesystem could not be read, and the caller lets the
 * upload through: the guard protects a working instance, and a guard that
 * turns its own failure into an outage is the thing it was built to prevent.
 */
export async function diskState(): Promise<DiskState | null> {
  const now = Date.now();
  if (!cached || now - cached.at > CACHE_MS) {
    let usedPercent: number | null = null;
    try {
      const r = await readDisk(filesRoot());
      // df's arithmetic: blocks reserved for root count as used, because a
      // non-root writer cannot have them.
      const used = r.blocks - r.bfree;
      const total = used + r.bavail;
      if (total > 0) {
        usedPercent = Math.round((used / total) * 1000) / 10;
      }
    } catch {
      usedPercent = null;
    }
    cached = { at: now, usedPercent };
  }
  if (cached.usedPercent === null) return null;

  const fullAt = fullAtPercent();
  const warnAt = fullAt - 10;
  const usedPercent = cached.usedPercent;
  return {
    usedPercent,
    fullAtPercent: fullAt,
    warnAtPercent: warnAt,
    state:
      usedPercent >= fullAt
        ? "full"
        : usedPercent >= warnAt
          ? "nearly-full"
          : "ok",
  };
}

/** What a refused upload is told: what is wrong, and the way out. */
export function diskFullMessage(disk: DiskState): string {
  return `the disk holding the file store is ${disk.usedPercent}% full and uploads stop at ${disk.fullAtPercent}% so the rest of the platform can keep working — delete files you no longer need, or have your administrator grow the volume, then try again`;
}

/** Swap the filesystem out from under the guard, and forget what it saw. */
export function fakeDiskForTest(read: ReadDisk | null): void {
  readDisk = read ?? readReal;
  cached = null;
}
