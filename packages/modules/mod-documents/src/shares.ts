/**
 * Handing one file to somebody who has no account here.
 *
 * What businesses do instead is attach it to an email, which is a copy they
 * can never withdraw and never see again. A link can be revoked, can expire on
 * its own, and can be made to ask for a password.
 */

import { dayOf } from "@sentrello/db/day";

export interface ShareRow {
  id: string;
  /** Only so the verdict can ask which day it is where the business is. */
  organizationId: string;
  tokenHash: string;
  passwordHash: string | null;
  expiresAt: Date | null;
  /** Uses allowed before the link dies; null is unlimited. */
  maxDownloads: number | null;
  downloadCount: number;
}

/** 32 random bytes, URL-safe. The token is the whole credential. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * SHA-256 of a token, hex — what the database keeps and what lookups use.
 *
 * Plain SHA-256, not Argon2id like the passwords: a share token is 32 random
 * bytes, so there is nothing to brute-force, and this route is hit by
 * strangers. It must match the migration's
 * `encode(sha256(convert_to(token, 'UTF8')), 'hex')` byte for byte, or every
 * link issued before the migration dies.
 */
export function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token, "utf8").digest("hex");
}

/** Constant time: a token check that leaks timing is not a check. */
export function tokenMatches(supplied: string, expected: string): boolean {
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

/** Argon2id, through the runtime's own implementation. */
export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password);
}

export type ShareVerdict =
  | { ok: true }
  | { ok: false; reason: "unknown" | "expired" | "exhausted" | "password" };

/**
 * Whether a link may be followed, given what the visitor supplied.
 *
 * An unknown token, an expired one and one past its download limit all come
 * back as something the route turns into a 404: telling a stranger that a
 * link is real but stale tells them the link was real.
 */
export async function check(
  share: ShareRow | undefined,
  password: string | null,
  /**
   * The business's today, as `dayIn(now, zone)` gives it.
   *
   * A day rather than a moment, because the expiry is one: the screen offers a
   * `type="date"` control, so what is stored is the day somebody picked. Compared
   * with the clock it retired the link at the first second of that day — the whole
   * of it gone, and from the evening before for a business west of Greenwich.
   *
   * Required rather than defaulted, so every caller has to say which day it means
   * and none can quietly get the server's.
   */
  today: Date,
): Promise<ShareVerdict> {
  if (!share) return { ok: false, reason: "unknown" };
  if (share.expiresAt && dayOf(share.expiresAt).getTime() < today.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (
    share.maxDownloads !== null &&
    share.downloadCount >= share.maxDownloads
  ) {
    return { ok: false, reason: "exhausted" };
  }
  if (share.passwordHash) {
    if (!password) return { ok: false, reason: "password" };
    const right = await Bun.password.verify(password, share.passwordHash);
    if (!right) return { ok: false, reason: "password" };
  }
  return { ok: true };
}

/**
 * Whether an indexed lookup's row really belongs to the supplied token.
 *
 * The unique index on `token_hash` does the finding; this re-checks the match
 * in constant time so the comparison the security rests on is ours, not the
 * planner's.
 */
export function rowMatches(
  row: { tokenHash: string } | undefined,
  supplied: string,
): boolean {
  return row !== undefined && tokenMatches(hashToken(supplied), row.tokenHash);
}
