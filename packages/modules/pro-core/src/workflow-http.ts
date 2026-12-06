import { mayCall, type Reachable, sendChecked } from "@sentrello/module-sdk";

/**
 * Letting an automation call something else, without letting it call *us*.
 *
 * This is the step that turns "Sentrello does what we need" into "Sentrello
 * fits what we already have" — post to Slack, tell a warehouse, nudge an app
 * somebody wrote. It is also the most dangerous thing in the module, and the
 * danger is not the obvious one.
 *
 * **The server making the request is inside the business's network.** A URL is
 * typed by somebody with permission to write automations, and the request goes
 * out from a machine that can reach the database, the other containers, the
 * hypervisor's metadata service and anything else on the private network. On a
 * cloud host, `http://169.254.169.254/` hands out credentials to whoever asks
 * from the right place — and this would be asking from the right place. That is
 * server-side request forgery, and "only an admin can configure it" is not an
 * answer: an admin account is exactly what somebody who has phished their way
 * in is using.
 *
 * `mayCall` — the SDK's judgement, shared with every module that calls out —
 * does the checking: a name is resolved and the resolved address is what is
 * judged, private/loopback/link-local/carrier-NAT ranges are refused in both
 * IPv4 and IPv6, and plain http is refused unless the automation said so.
 * What is left here is what only this step needs: not following redirects,
 * and re-judging on every attempt via `mayCall` rather than once at save time.
 * The call goes out through `sendChecked`, which connects to the addresses
 * `mayCall` judged rather than asking DNS again, so an answer that changes
 * between the check and the connection changes nothing.
 */

type Sender = (
  url: string,
  init: RequestInit,
  to: Reachable,
) => Promise<Response>;

/**
 * The sender a step uses when nobody hands `callOut` one. A test that runs a
 * whole step, rather than `callOut` itself, swaps it here; it used to swap
 * the global `fetch`, which this no longer calls.
 */
export const outbound: { send: Sender } = { send: sendChecked };

/** How long an automation may wait for somebody else's server. */
export const TIMEOUT_MS = 10_000;

/** How much of an answer is worth keeping in a run log. */
const MAX_BODY = 8_000;

export async function callOut(
  settings: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    allowInsecure?: boolean;
  },
  /*
   * The sender, so a test can watch without anything leaving the machine. Typed
   * as the one call rather than as `fetch` itself: `typeof fetch` carries
   * `preconnect`, and demanding a stand-in implement that is asking a test to
   * pretend to be a browser.
   */
  send: Sender = (url, init, to) => outbound.send(url, init, to),
): Promise<
  | { status: "done"; output: Record<string, unknown> }
  | { status: "failed"; detail: string; retry?: true }
> {
  const url = String(settings.url ?? "").trim();
  if (!url) return { status: "failed", detail: "a call needs an address" };

  const allowed = await mayCall(url, {
    allowInsecure: settings.allowInsecure === true,
  });
  if (!allowed.ok) return { status: "failed", detail: allowed.why };

  const method = String(settings.method ?? "POST").toUpperCase();
  const controller = new AbortController();
  const giveUp = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const answer = await send(
      url,
      {
        method,
        headers: {
          "content-type": "application/json",
          ...(settings.headers ?? {}),
        },
        body: method === "GET" || method === "HEAD" ? undefined : settings.body,
        // A redirect is the same check again from somewhere we are no longer
        // looking. An automation that needs one can be pointed at where it ends.
        redirect: "manual",
        signal: controller.signal,
      },
      allowed,
    );

    const text = await firstOf(answer, MAX_BODY);

    /*
     * A refusal by the other end is a failure of the automation, and says so.
     *
     * The alternative — treating any answer as success because a request was
     * made — is an automation that reports it told the warehouse every time the
     * warehouse said no.
     */
    if (!answer.ok) {
      // Busy, timed out or broken at their end is worth asking again; any
      // other refusal is the same refusal next time.
      const passing =
        answer.status >= 500 || answer.status === 429 || answer.status === 408;
      return {
        status: "failed",
        detail: `that server answered ${answer.status}`,
        ...(passing ? { retry: true as const } : {}),
      };
    }

    return { status: "done", output: { status: answer.status, body: text } };
  } catch (error) {
    const why =
      (error as Error).name === "AbortError"
        ? "that server did not answer in ten seconds"
        : (error as Error).message.slice(0, 200);
    return { status: "failed", detail: why, retry: true };
  } finally {
    clearTimeout(giveUp);
  }
}

/**
 * The start of an answer, and not a byte past it.
 *
 * `answer.text()` and then a slice kept the right amount and held all of it
 * first. The address is whoever the automation names, and a server that
 * answers with a stream of nonsense fills this process's memory for the ten
 * seconds the timeout allows, on the machine every other screen runs on. Read
 * until there is enough, then hang up.
 */
async function firstOf(answer: Response, chars: number): Promise<string> {
  const reader = answer.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < chars) {
    const { done, value } = await reader.read();
    text += done ? decoder.decode() : decoder.decode(value, { stream: true });
    if (done) break;
  }
  await reader.cancel().catch(() => {});
  return text.slice(0, chars);
}
