/**
 * This instance's own address, for every absolute link it writes.
 *
 * An invitation, a password reset, a portal link, a share link, a webhook
 * address to paste into a processor: each is read somewhere other than the
 * request that made it, so each has to name the address the operator
 * configured. Twelve places wrote
 * `SENTRELLO_BASE_URL ?? new URL(c.req.url).origin` instead, and
 * `c.req.url` is built from the Host header. On an instance
 * reached directly, or behind a proxy that passes Host through, whoever sent
 * the request chose the domain in the link, and the link went out in our own
 * email. Found 13 October 2026.
 *
 * Two answers, because two kinds of caller want different things when nothing
 * is configured.
 */

/** What Better Auth is given when nothing is configured; one default, not two. */
export const DEFAULT_BASE_URL = "http://localhost:3000";

/**
 * The configured address, trimmed and without a trailing slash, or null.
 *
 * For anything read later and elsewhere: a reminder sent by a job, an
 * unsubscribe link, a customer's account page. A link to localhost in a
 * customer's inbox is a link to nowhere, so a caller with null leaves the
 * link out.
 */
export function configuredBaseUrl(): string | null {
  return process.env.SENTRELLO_BASE_URL?.trim().replace(/\/+$/, "") || null;
}

/**
 * The configured address, or the same default sign-in uses.
 *
 * For a link handed back to somebody at a screen right now, who would
 * rather see a wrong address they can recognise than nothing. Never the
 * request's own host.
 */
export function baseUrl(): string {
  return configuredBaseUrl() ?? DEFAULT_BASE_URL;
}

/**
 * Why the configured address cannot be used, or null when it can.
 *
 * Every write made with a session cookie compares its origin with this
 * address, so `example.com` without a scheme did not fail once at boot: it
 * failed on every write a browser made, as a 500 that named nothing. The
 * installer always writes a scheme; a hand-edited env file need not. Asked
 * once at boot, where the answer can name the variable.
 */
export function unusableBaseUrl(
  value: string | null = configuredBaseUrl(),
): string | null {
  if (value === null) return null;
  let protocol = "";
  try {
    protocol = new URL(value).protocol;
  } catch {}
  if (protocol === "http:" || protocol === "https:") return null;
  return `SENTRELLO_BASE_URL is "${value}", which is not an address a browser can open. Write it with its scheme, for example https://example.com, then restart.`;
}
