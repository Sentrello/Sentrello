import { createHmac, randomBytes } from "node:crypto";
import { db, eq } from "@sentrello/db";
import { type Place, locate } from "./geo";
import { settings, visitorSalts } from "./schema";

/**
 * Recognising somebody without knowing who they are.
 *
 * A business needs to know how many people clicked and whether the same person
 * came back — not which person. So what goes in the row is an HMAC of the
 * address and the browser string under a salt, and the salt is what decides
 * how long "the same person" lasts.
 *
 * **The window is the business's choice, thirty days by default.** A daily
 * salt makes a returning customer a new person every morning, which is useless
 * for a campaign that runs for a fortnight. A salt that never rotates makes
 * the hashes permanent, which is a different thing entirely.
 *
 * Rotating at all is what keeps this honest: when a window ends, that window's
 * salt row is all that connects its hashes to anything, and deleting it makes
 * them permanently meaningless. That is the only real answer to "forget me"
 * when what you hold is a hash.
 *
 * The address itself is kept only if the business turned that on, and only for
 * as long as they said. See `settings.storeAddresses`.
 */

interface Config {
  windowDays: number;
  storeAddresses: boolean;
}

/** In memory per business, because it is read on every single click. */
const cached = new Map<string, { at: number; config: Config }>();
const saltCache = new Map<string, string>();

const A_MINUTE = 60_000;

export async function configFor(organizationId: string): Promise<Config> {
  const found = cached.get(organizationId);
  if (found && Date.now() - found.at < A_MINUTE) return found.config;

  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, organizationId))
    .limit(1);

  const config: Config = {
    // Bounded, so a business cannot set a window so long that the salt never
    // rotates or so short that nothing is ever recognised.
    windowDays: Math.min(Math.max(row?.visitorWindowDays ?? 30, 1), 365),
    storeAddresses: row?.storeAddresses ?? false,
  };
  cached.set(organizationId, { at: Date.now(), config });
  return config;
}

/** Forget what was cached, so a change on the settings screen takes at once. */
export function forget(organizationId: string): void {
  cached.delete(organizationId);
  for (const key of [...saltCache.keys()]) {
    if (key.startsWith(`${organizationId}:`)) saltCache.delete(key);
  }
}

/** Which window a moment falls in, as a stable string. */
export function windowOf(at: Date, windowDays: number): string {
  const days = Math.floor(at.getTime() / 86_400_000);
  return String(Math.floor(days / windowDays) * windowDays);
}

async function saltFor(
  organizationId: string,
  window: string,
): Promise<string> {
  const key = `${organizationId}:${window}`;
  const known = saltCache.get(key);
  if (known) return known;

  const [existing] = await db
    .select()
    .from(visitorSalts)
    .where(eq(visitorSalts.window, key))
    .limit(1);
  if (existing) {
    saltCache.set(key, existing.salt);
    return existing.salt;
  }

  const salt = randomBytes(32).toString("hex");
  /**
   * Two clicks at the turn of a window both find nothing and both insert.
   *
   * Whichever loses takes the winner's salt rather than its own, or the same
   * visitor is counted twice for the rest of the window.
   */
  const [written] = await db
    .insert(visitorSalts)
    .values({ window: key, salt })
    .onConflictDoUpdate({ target: visitorSalts.window, set: { window: key } })
    .returning();

  const settled = written?.salt ?? salt;
  saltCache.set(key, settled);
  return settled;
}

/**
 * A visitor, as a number that cannot be turned back into a person.
 *
 * Null when there is nothing to hash. A request with no address and no browser
 * string is a health check or a broken proxy, and inventing an identity for it
 * would make the unique count meaningless.
 */
export async function visitorHash(
  organizationId: string,
  ip: string | null,
  userAgent: string | null,
  windowDays: number,
): Promise<string | null> {
  if (!ip && !userAgent) return null;
  const salt = await saltFor(organizationId, windowOf(new Date(), windowDays));
  return createHmac("sha256", salt)
    .update(`${ip ?? ""}|${userAgent ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * The address the request came from, according to the proxy in front of us.
 *
 * **`x-real-ip` first, and the right-most entry of `x-forwarded-for` after
 * it** — never the left-most, which is what this used to take.
 *
 * The usual advice is that the left-most entry is the original client, and it
 * holds for a proxy that *replaces* the header. Ours appends: nginx sets
 * `X-Forwarded-For` with `$proxy_add_x_forwarded_for`, which joins
 * `$remote_addr` onto whatever arrived. So on this deployment the left-most
 * entry is text the caller chose and the right-most is the one nginx added.
 *
 * It had no security consequence here and a real product one: every unique
 * visitor count, and every country on the places report, was keyed on a value
 * anybody could set per request. Send a new one each time and one visitor is
 * a thousand; send a fixed one and a thousand are one. A business reading its
 * own link analytics was reading whatever its visitors claimed.
 *
 * `x-real-ip` comes from `$remote_addr` and replaces anything sent, so it is
 * the first choice. An instance with nothing in front of it gets neither and
 * counts visitors by their browser string alone, which is worse but honest.
 *
 * trusted-header-on-purpose: this counts visitors, where best-effort is the right
 * trade and a forged entry is a wrong statistic rather than a bypassed guard. Every
 * other reader of these headers now goes through `callerKey`/`callerAddress`, which
 * honour `SENTRELLO_TRUSTED_PROXIES`, because a rate limit keyed on a value the
 * caller chooses is not a limit. This is the one place that wants the raw chain,
 * and `trusted-header.test.ts` is why it has to say so.
 */
export function clientAddress(headers: Headers): string | null {
  // trusted-header-on-purpose: visitor counting, as the note above explains.
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real.slice(0, 45);

  // trusted-header-on-purpose: the chain, for the same reason as above.
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const nearest = hops[hops.length - 1];
    if (nearest) return nearest.slice(0, 45);
  }
  return null;
}

/**
 * Where the visitor is.
 *
 * A header the proxy already set, then the local database, then nothing. Never
 * a request to anybody: see `geo.ts` for why there is deliberately no fourth
 * source.
 */
export function placeOf(headers: Headers, ip: string | null): Place {
  const pick = (...names: string[]) => {
    for (const name of names) {
      const value = headers.get(name);
      if (value) return decodeURIComponent(value).slice(0, 80);
    }
    return null;
  };

  const said = pick("cf-ipcountry", "x-vercel-ip-country", "x-geo-country");
  // "XX" is what Cloudflare sends for an address it cannot place.
  const country = said && said !== "XX" ? said.toUpperCase() : null;
  const region = pick(
    "cf-region-code",
    "x-vercel-ip-country-region",
    "x-geo-region",
  );
  const city = pick("cf-ipcity", "x-vercel-ip-city", "x-geo-city");
  if (country) return { country, region, city };

  return locate(ip);
}
