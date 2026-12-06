import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { stripComments } from "./scan-text";

/**
 * Whether this process may send anything to a customer-supplied URL.
 *
 * A webhook or HTTP-step URL is typed by somebody with permission to
 * configure a module, and the request goes out from a machine that can reach
 * the database, the other containers and the hypervisor's metadata service.
 * On a cloud host, `http://169.254.169.254/` hands out credentials to
 * whoever asks from the right place — and this would be asking from the
 * right place. That is server-side request forgery, and "only an admin can
 * configure it" is not an answer: an admin account is exactly what somebody
 * who has phished their way in is using.
 *
 * In the SDK because every module that calls out needs the same judgement,
 * and a second copy is a copy that lets one range through in one repository
 * only. The rules:
 *
 * - **A name is resolved first**, and the address it resolves to is what is
 *   judged. Refusing `127.0.0.1` while allowing a domain that points at it
 *   would be a check that only stops the honest.
 * - **Every address it resolves to is judged**, not just the first. A name
 *   can carry a public record and a private one, and which of them `fetch`
 *   connects to is not ours to choose; one private answer refuses the lot.
 * - **Private, loopback, link-local, carrier-NAT, multicast, reserved and
 *   unspecified addresses are refused**, in both IPv4 and IPv6, including
 *   IPv4 carried inside IPv6.
 * - **Senders must not follow redirects** — a redirect is the same check
 *   again from a place we are no longer looking.
 * - **https unless somebody says otherwise**, because business data over
 *   plain http is business data anybody on the path can read.
 * - **Judged again before every send**, by the caller, because DNS can
 *   change its answer between the day a URL was accepted and today — a
 *   creation-time check is exactly what rebinding defeats.
 * - **Sent to the addresses that were judged**, with `sendChecked`, and never
 *   to a second answer. `fetch(url)` resolves the name again for itself, and
 *   a name whose answer changes between the check and the connection reaches
 *   an address nobody looked at.
 */

/**
 * IPv4 ranges that are not the public internet, as first address and prefix
 * length. The first lot is the original list; the rest arrived on 4 December
 * 2026, when a read of this file found a sender would go to all of them:
 * multicast and the old class E (broadcast included) are nowhere a webhook
 * lives, and the benchmarking and protocol-assignment blocks are where test
 * networks and odd appliances sit inside a data centre. The three
 * documentation blocks followed on 5 December, as IPv6's 2001:db8::/32
 * already had: nothing on the internet answers from them.
 */
const V4_PRIVATE: readonly [string, number][] = [
  ["0.0.0.0", 8], // "this network", unspecified included
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT: not the public internet either
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, and the metadata one
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation, TEST-NET-1
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation, TEST-NET-2
  ["203.0.113.0", 24], // documentation, TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and 255.255.255.255 with it
];

function v4Number(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function inV4(address: string, base: string, bits: number): boolean {
  const size = 2 ** (32 - bits);
  return (
    Math.floor(v4Number(address) / size) === Math.floor(v4Number(base) / size)
  );
}

/**
 * An IPv6 address as its eight 16-bit words, whichever way it was spelt.
 *
 * Read in full rather than matched by prefix, because the prefix matching it
 * replaced let spellings through: `0:0:0:0:0:0:0:1` is `::1`, and `fe80::/10`
 * runs to `febf`, which a `startsWith("fe80")` does not.
 */
function v6Words(address: string): number[] {
  // A zone is not part of the address. Cut at the index rather than with a
  // regex, which CodeQL reads as polynomial on a long input.
  const lower = address.toLowerCase();
  const zone = lower.indexOf("%");
  let text = zone === -1 ? lower : lower.slice(0, zone);
  const tail = text.split(":").pop() ?? "";
  if (isIP(tail) === 4) {
    const n = v4Number(tail);
    const hex = `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
    text = text.slice(0, text.length - tail.length) + hex;
  }
  const [head = "", rest] = text.split("::");
  const words = (part: string) =>
    part ? part.split(":").map((w) => Number.parseInt(w, 16)) : [];
  const front = words(head);
  if (rest === undefined) return front;
  const back = words(rest);
  return [...front, ...Array(8 - front.length - back.length).fill(0), ...back];
}

function v4From(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/**
 * The IPv4 address an IPv6 one carries, or null.
 *
 * `::ffff:127.0.0.1` is loopback, and so is `::ffff:7f00:1`, the same address
 * after a URL parser has normalised it, which is the form that actually
 * arrives. The old IPv4-translated spelling, NAT64 (`64:ff9b::/96`) and 6to4
 * (`2002::/16`) carry one too, and a gateway that translates them hands the
 * connection to whatever IPv4 address is inside.
 */
function carriedV4(w: number[]): string | null {
  const zeros = (from: number, to: number) =>
    w.slice(from, to).every((x) => x === 0);
  const low = () => v4From(w[6] ?? 0, w[7] ?? 0);
  if (zeros(0, 5) && w[5] === 0xffff) return low();
  if (zeros(0, 4) && w[4] === 0xffff && w[5] === 0) return low();
  if (w[0] === 0x64 && w[1] === 0xff9b && zeros(2, 6)) return low();
  if (w[0] === 0x2002) return v4From(w[1] ?? 0, w[2] ?? 0);
  return null;
}

/** As far as we are concerned, nothing on this list is on the internet. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    return V4_PRIVATE.some(([base, bits]) => inV4(address, base, bits));
  }
  if (kind === 6) {
    const w = v6Words(address) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const zeros = (from: number, to: number) =>
      w.slice(from, to).every((x) => x === 0);
    // An IPv4 address wearing an IPv6 hat is judged as the one it carries.
    const inside = carriedV4(w);
    if (inside) return isPrivateAddress(inside);
    // Unspecified, loopback, and the deprecated IPv4-compatible block they sit in.
    if (zeros(0, 6)) return true;
    if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1) return true; // local-use NAT64
    // Teredo carries an IPv4 address too, obfuscated; refused whole rather
    // than unwrapped. 2001:0::/32 only, not the rest of 2001::/16.
    if (w[0] === 0x2001 && w[1] === 0) return true;
    if (w[0] === 0x2001 && w[1] === 0xdb8) return true; // documentation
    if (w[0] === 0x100 && zeros(1, 4)) return true; // discard-only, 100::/64
    if ((w[0] & 0xfe00) === 0xfc00) return true; // unique-local
    if ((w[0] & 0xffc0) === 0xfe80) return true; // link-local
    if ((w[0] & 0xffc0) === 0xfec0) return true; // site-local, deprecated but routed inside
    if ((w[0] & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return false;
}

/**
 * Link-local, in either version and in an IPv6 hat: where a cloud host hands
 * out credentials to whatever asks, so refused even where private is wanted.
 */
export function isLinkLocalAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return inV4(address, "169.254.0.0", 16);
  if (kind !== 6) return false;
  const w = v6Words(address);
  const inside = carriedV4(w);
  if (inside) return isLinkLocalAddress(inside);
  return ((w[0] ?? 0) & 0xffc0) === 0xfe80;
}

export interface Reachable {
  ok: true;
  address: string;
  /** Every address the name resolved to, all of them judged. */
  addresses: string[];
}

export interface Refused {
  ok: false;
  why: string;
}

/** Whether anything may be sent to this address, and why not when not. */
export async function mayCall(
  url: string,
  opts: {
    allowInsecure?: boolean;
    /** Every address a name resolves to; a test's stand-in for DNS. */
    resolve?: (host: string) => Promise<string[]>;
  } = {},
): Promise<Reachable | Refused> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, why: "that is not a web address" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, why: "only http and https can be called" };
  }
  if (parsed.protocol === "http:" && !opts.allowInsecure) {
    return {
      ok: false,
      why: "that address is not https, so anything sent to it can be read on the way",
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [host]
    : await (opts.resolve ?? resolveAll)(host).catch(() => []);
  const [address] = addresses;
  if (!address) {
    return { ok: false, why: "that address does not resolve to anything" };
  }
  if (addresses.some(isPrivateAddress)) {
    return {
      ok: false,
      why: "that address is inside this server's own network, which a webhook may not reach",
    };
  }
  return { ok: true, address, addresses };
}

/**
 * Cloud metadata services that do not sit on link-local: one in unique-local
 * IPv6, one in carrier-NAT space, and one on a public address. The rest live
 * at 169.254.169.254, which link-local already covers.
 */
const METADATA_V4 = new Set([
  "169.254.169.254",
  "100.100.100.200",
  "168.63.129.16",
]);
const METADATA_V6 = new Set([v6Words("fd00:ec2::254").join(":")]);

/**
 * Where nothing a business owns can be, wherever else it may be.
 *
 * The one rule for things that are allowed inside the network, a mail relay
 * and a receipt printer among them: link-local in every form it can be
 * carried in (mapped, NAT64, 6to4, and Teredo refused whole rather than
 * unwrapped), unspecified, multicast, broadcast and the rest of the reserved
 * block, and the cloud metadata addresses that sit outside link-local.
 */
export function isOffLimits(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    return (
      METADATA_V4.has(address) ||
      inV4(address, "0.0.0.0", 8) ||
      inV4(address, "169.254.0.0", 16) ||
      inV4(address, "224.0.0.0", 4) ||
      inV4(address, "240.0.0.0", 4)
    );
  }
  if (kind !== 6) return true;
  const w = v6Words(address);
  const inside = carriedV4(w);
  if (inside) return isOffLimits(inside);
  const first = w[0] ?? 0;
  return (
    w.every((x) => x === 0) ||
    (first === 0x2001 && w[1] === 0) || // Teredo
    (first & 0xffc0) === 0xfe80 || // link-local
    (first & 0xff00) === 0xff00 || // multicast
    METADATA_V6.has(w.join(":"))
  );
}

/**
 * Whether this server may hand mail to a relay at this host, and the address
 * to hand it to.
 *
 * The opposite of `mayCall` on private addresses: a relay on the same machine
 * or the office network is how a great many businesses send mail, so loopback
 * and private are allowed, and `isOffLimits` decides the rest. Every address
 * the name resolves to is judged, as in `mayCall`, and one bad answer refuses
 * the lot. The caller connects to the address returned, not the name, so a
 * second DNS answer cannot be a different place from the one judged.
 *
 * Only for hosts typed into the app. The platform's own mail is set in the
 * environment by whoever runs the server, who can reach the network anyway.
 */
export async function mayRelayTo(
  host: string,
  opts: {
    /** Every address a name resolves to; a test's stand-in for DNS. */
    resolve?: (host: string) => Promise<string[]>;
  } = {},
): Promise<Reachable | Refused> {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  const addresses = isIP(bare)
    ? [bare]
    : await (opts.resolve ?? resolveAll)(bare).catch(() => []);
  const [address] = addresses;
  if (!address) {
    return { ok: false, why: "that name does not resolve to anything" };
  }
  if (addresses.some(isOffLimits)) {
    return {
      ok: false,
      why: "that is a link-local, cloud metadata, unspecified, multicast or broadcast address, and no mail server can be at it",
    };
  }
  return { ok: true, address, addresses };
}

/** Answers with no body, which a `Response` refuses to be given one for. */
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * Send to a URL `mayCall` passed, connecting only to the addresses it judged.
 *
 * The name stays the name everywhere the other end sees it: the `Host`
 * header, and for https the name in the handshake and the one the
 * certificate is checked against. Only the connection is pinned, through a
 * `lookup` that hands back the judged addresses and never asks DNS again.
 * `fetch` cannot do this — it has no way to name the server for the
 * handshake while connecting to an address — so this is `node:http`.
 *
 * Redirects are never followed; a 3xx comes back as itself. With no
 * `signal`, `deadline()` applies, so a call made through this cannot wait
 * for ever. The body streams, so a caller that reads only the start of an
 * answer and cancels holds only the start of it.
 */
export function sendChecked(
  url: string,
  init: RequestInit,
  checked: Reachable,
): Promise<Response> {
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const addresses = checked.addresses.length
    ? checked.addresses
    : [checked.address];
  if (init.body != null && typeof init.body !== "string") {
    return Promise.reject(new Error("only a text body can be sent"));
  }
  const signal = init.signal ?? deadline();
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const request = send(
      {
        protocol: target.protocol,
        hostname: host,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        servername: isIP(host) ? undefined : host,
        lookup: (_name, opts, done) => {
          const all = addresses.map((address) => ({
            address,
            family: isIP(address),
          }));
          const [first] = all;
          if ((opts as { all?: boolean }).all) {
            (done as (e: null, a: typeof all) => void)(null, all);
          } else if (first) {
            done(null, first.address, first.family);
          }
        },
      },
      (answer) => {
        const status = answer.statusCode ?? 0;
        if (status < 200 || status > 599) {
          answer.destroy();
          return reject(new Error(`that server answered ${status}`));
        }
        const headers = new Headers();
        const raw = answer.rawHeaders;
        for (let i = 0; i + 1 < raw.length; i += 2) {
          headers.append(raw[i] as string, raw[i + 1] as string);
        }
        const chunks = answer[Symbol.asyncIterator]();
        const body =
          NO_BODY.has(status) || init.method === "HEAD"
            ? null
            : new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const { done, value } = await chunks.next();
                  if (done) {
                    signal.removeEventListener("abort", stop);
                    controller.close();
                  } else controller.enqueue(new Uint8Array(value));
                },
                cancel() {
                  signal.removeEventListener("abort", stop);
                  answer.destroy();
                },
              });
        if (!body) {
          signal.removeEventListener("abort", stop);
          answer.resume();
        }
        resolve(
          new Response(body, {
            status,
            statusText: answer.statusMessage ?? "",
            headers,
          }),
        );
      },
    );
    function stop() {
      request.destroy(signal.reason);
      reject(signal.reason);
    }
    signal.addEventListener("abort", stop, { once: true });
    request.on("error", (error) => {
      signal.removeEventListener("abort", stop);
      reject(error);
    });
    request.end(init.body ?? undefined);
  });
}

/*
 * Every record, not the first. Until 4 December 2026 this asked for one, and
 * a name with a public record and a private one passed on the public one
 * while `fetch`, resolving for itself, was free to connect to the other.
 */
export async function resolveAll(host: string): Promise<string[]> {
  const answers = await lookup(host, { all: true });
  return answers.map((a) => a.address);
}

/**
 * What goes in an outbound call's signature header:
 * `t=<unix seconds>,v1=<hex>`.
 *
 * The HMAC covers the timestamp as well as the body, so a captured call
 * cannot be replayed later as a fresh one — a receiver that checks the
 * timestamp is checking something the signature vouches for.
 */
export function signOutbound(
  secret: string,
  timestamp: number,
  body: string,
): string {
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/**
 * A deadline on anything sent while somebody is waiting for a screen.
 *
 * `fetch` has no timeout of its own. A call that is refused fails in
 * milliseconds and is easy to handle; a call that is *accepted and never
 * answered* hangs for as long as the socket stays open, which on a
 * blackholing firewall is for ever. The handler waiting on it holds its
 * database connection the whole time, and the pool is ten — so ten hung
 * requests take the instance down completely. Every screen of every module,
 * because they all share the pool, with Postgres perfectly healthy
 * throughout and nothing in any log.
 *
 * That is not a thought experiment. On 27 September 2026 two walks
 * lost their instance mid-run, and the screens they died on were the ones
 * whose route asks an outside service for a figure: Sentrello's own SEO
 * cloud, from `GET /api/seo/settings`, on a runner that cannot always reach
 * it. The caller already handled the *error* — "a balance we cannot reach is
 * not a reason for the screen to fail" — and a call that never answers is
 * not an error.
 *
 * So: **anything a request makes to another host takes one of these.** A job
 * can wait, because nobody is looking at it and it holds no browser open; a
 * request cannot. Fifteen seconds is far longer than any of these should
 * take and short enough that a wedged one frees its connection while the
 * screen is still worth drawing.
 */
export function deadline(ms = 15_000): AbortSignal {
  return AbortSignal.timeout(ms);
}

/*
 * Verified rather than assumed, 27 September 2026: a `Bun.serve` that accepts
 * the connection and never answers, fetched with a one-second deadline,
 * rejects with `TimeoutError` after 1002ms. Bun's `fetch` honours the signal
 * mid-flight, which is the whole premise above and would be worth nothing if
 * it did not.
 *
 * Not kept as a test: the figure that matters in the real calls is fifteen
 * seconds, so proving it end to end costs fifteen seconds on every commit to
 * re-establish a platform behaviour. `findUntimedFetch` guards the part that
 * can actually drift — whether the signal is there at all.
 */

/** One place a request calls out with nothing to stop it waiting for ever. */
export interface UntimedCall {
  line: number;
  say: string;
}

/**
 * Every `fetch` in this source that could hang for ever.
 *
 * The rule `deadline` states, made checkable. A hung outbound call holds a
 * database connection until its socket closes, and ten of those is an
 * instance that answers nothing — so this is not a style preference, it is
 * the difference between one slow screen and a business whose whole product
 * has stopped.
 *
 * Source-level rather than a runtime wrapper, because the thing worth
 * catching is somebody writing the seventeenth call next year and not
 * knowing. A `fetch` that genuinely wants to wait — a job, a stream, a
 * download — says so with `// outbound-ignore:` and its reason on the line
 * above, which is a decision rather than an omission.
 *
 * Deliberately crude about what counts: it reads the call's own parentheses
 * and asks whether the word `signal` appears between them. A call that
 * builds its options elsewhere will be flagged and should pass its signal
 * where a reader can see it.
 */
export function findUntimedFetch(source: string): UntimedCall[] {
  const lines = source.split("\n");
  // Comments first, or a docblock explaining `fetch(path)` is a finding.
  const clean = stripComments(source);
  const out: UntimedCall[] = [];
  for (const match of clean.matchAll(/\bfetch\(/g)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = clean.length;
    for (let i = open; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    const call = clean.slice(open, close);
    if (call.includes("signal")) continue;
    // The browser's own calls: a hung one there costs a screen, not an
    // instance, and the page is what aborts it.
    if (/^\(\s*[`"']\//.test(call)) continue;
    const line = clean.slice(0, match.index).split("\n").length;
    if (lines[line - 2]?.includes("outbound-ignore:")) continue;
    out.push({
      line,
      say: "a fetch with no signal — a request holding a connection can wait for ever; pass `deadline()`, or say why above it with `// outbound-ignore:`",
    });
  }
  return out;
}
