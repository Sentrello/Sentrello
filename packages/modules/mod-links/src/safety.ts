/**
 * What a destination is allowed to be.
 *
 * Every URL in this module is typed by a person and then handed to somebody
 * else's browser. `javascript:` in a destination is a script running on
 * whatever page the link was opened from; `data:` is a page the business's own
 * domain appears to be serving. Neither is a redirect, and a shortener that
 * accepts them is a phishing kit with a login screen.
 *
 * So the rule is an allow-list of two schemes rather than a list of things to
 * refuse — a deny-list is a list somebody has to keep complete for ever.
 */
export function safeDestination(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 2048) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  /**
   * The only check, and it is enough.
   *
   * There was a second one here for a URL with no host. Nothing can reach it:
   * `new URL` throws on `http://` and on `https://`, so every string that
   * parses *and* carries one of these two schemes has a host. A guard no test
   * can make fail is a guard nobody can trust — this comment is here so the
   * next person does not add it back as defence.
   */
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.toString();
}

/**
 * Keys this instance keeps for itself.
 *
 * A link is served under a prefix on the instance's own host precisely so it
 * cannot shadow the application, but a custom domain answers on the bare path
 * and the same instance serves both. These are the paths that must keep
 * meaning what they mean whatever a business calls a link.
 */
const RESERVED = new Set([
  "api",
  "_",
  "healthz",
  "modules",
  "assets",
  "favicon.ico",
  "robots.txt",
  "sitemap.xml",
]);

/**
 * A key somebody typed, or the reason it cannot be used.
 *
 * Case is kept, because every shortener's links are case-sensitive and a
 * business that has printed `/Spring` on a poster needs `/Spring` to work.
 * What is refused is anything that would not survive being written down: a
 * slash makes a path, a space makes two links, and a dot at the front makes a
 * file nobody can see.
 */
export function readKey(value: unknown): string | { error: string } {
  // Text or nothing: `String(["500"])` is "500", a link named by a list.
  if (value !== undefined && value !== null && typeof value !== "string") {
    return { error: "the end of the address has to be text" };
  }
  const key = (value ?? "").trim();
  if (!key) return { error: "give the link a name for the end of the address" };
  if (key.length > 190) return { error: "that is too long to be a short link" };
  if (!/^[A-Za-z0-9._~-]+$/.test(key)) {
    return {
      error:
        "letters, numbers, dots, dashes and underscores — nothing that needs escaping in an address",
    };
  }
  if (key.startsWith(".")) return { error: "it cannot start with a dot" };
  if (RESERVED.has(key.toLowerCase())) {
    return { error: `"${key}" is a name this instance needs for itself` };
  }
  return key;
}

/** A host somebody typed, lowercased and stripped of anything decorative. */
export function readHost(value: unknown): string | { error: string } {
  if (value !== undefined && value !== null && typeof value !== "string") {
    return { error: "a domain has to be text" };
  }
  const host = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "");
  if (!host) return { error: "which domain" };
  if (
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
      host,
    )
  ) {
    return { error: "that is not a domain name" };
  }
  if (host.length > 253) return { error: "that is not a domain name" };
  return host;
}

/**
 * The destination with the link's campaign tags on it.
 *
 * Set rather than appended: a destination that already carries `utm_source`
 * and a link that says something different would otherwise arrive with both,
 * and which one the business's own analytics believes is undefined.
 */
export function withUtm(
  url: string,
  utm: {
    utmSource?: string | null;
    utmMedium?: string | null;
    utmCampaign?: string | null;
    utmTerm?: string | null;
    utmContent?: string | null;
  },
): string {
  const parsed = new URL(url);
  const pairs: [string, string | null | undefined][] = [
    ["utm_source", utm.utmSource],
    ["utm_medium", utm.utmMedium],
    ["utm_campaign", utm.utmCampaign],
    ["utm_term", utm.utmTerm],
    ["utm_content", utm.utmContent],
  ];
  for (const [name, value] of pairs) {
    if (value) parsed.searchParams.set(name, value);
  }
  return parsed.toString();
}

/**
 * Which of an A/B test's destinations this visitor gets.
 *
 * From the visitor's own hash rather than at random, so somebody who clicks
 * the same link twice lands in the same place twice. A test that reshuffles on
 * every click measures how often people click, not which page works.
 *
 * The percentages are treated as weights and normalised, so a business that
 * typed 30 and 30 gets an even split rather than 40% of its traffic falling
 * off the end of the list.
 */
export function variantFor(
  variants: { url: string; percent: number }[],
  visitorHash: string,
): string | null {
  const usable = variants.filter(
    (variant) => safeDestination(variant.url) && variant.percent > 0,
  );
  if (usable.length === 0) return null;

  const total = usable.reduce((sum, variant) => sum + variant.percent, 0);
  // A stable number in [0, 1) from the visitor, not from the clock.
  const position = bucket(visitorHash) * total;

  let running = 0;
  for (const variant of usable) {
    running += variant.percent;
    if (position < running) return variant.url;
  }
  return usable[usable.length - 1]?.url ?? null;
}

/** A stable fraction in [0, 1) from an opaque string. */
function bucket(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 10_000) / 10_000;
}
