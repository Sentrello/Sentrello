import { deadline } from "@sentrello/module-sdk";

/**
 * Sending, with a deadline.
 *
 * `fetch` has no timeout of its own, and an invoice is sent while somebody
 * is watching a button say "Sending…". A call that is accepted and never
 * answered holds the request — and its database connection — until the
 * socket closes. See `deadline` in the SDK's `outbound`.
 */
const send = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, signal: init.signal ?? deadline() });

import nodemailer from "nodemailer";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  /**
   * The plain-text half. Derived from the HTML when a caller does not write
   * one, which is every caller — see `plainText`.
   */
  text?: string;
  from?: string;
  /**
   * Extra headers, for the ones that change how a message is treated rather
   * than what it says.
   *
   * `List-Unsubscribe` is why this exists: Gmail and Outlook show a one-click
   * unsubscribe when it is present and weigh its absence against a sender's
   * reputation, so a bulk sender without it is a bulk sender whose mail
   * gradually stops arriving.
   */
  headers?: Record<string, string>;
  /**
   * The same message asked for twice is one message.
   *
   * A send that times out may still have been delivered, and a caller that
   * retries — the overdue chase does, an hour later — would ask the customer
   * twice. Given a key, the provider recognises the second ask and answers it
   * with the first. Stable across every retry of one letter, and different for
   * the next letter: `overdue-rule/<invoice>/<rule>`, never a fresh uuid.
   *
   * Known limit: only Resend's API honours it, for twenty-four hours. SMTP has
   * no such thing, so over SMTP a timed-out send can still arrive twice.
   */
  idempotencyKey?: string;
}

/**
 * The same message, for a reader who is not being shown HTML.
 *
 * Every message this product sends was HTML and nothing else, and that costs
 * more here than it would elsewhere. A self-hosted business sends its
 * invoices from its own domain with no sending reputation at all, and an
 * HTML-only message is one a spam filter marks down for being HTML-only —
 * SpamAssassin has a rule for exactly it. The difference is the inbox or the
 * junk folder, for the message that asks to be paid.
 *
 * It also decides what Gmail shows under the subject line, and it is the
 * whole of what a watch, a terminal client, or somebody who has told their
 * mail client to prefer plain text ever sees.
 *
 * Derived here rather than written fourteen times, because a second copy of
 * each message is a second copy to keep true — and a text part that has
 * drifted from the HTML is worse than none.
 *
 * **A link becomes its words and its address.** `<a href="…">Pay this
 * invoice</a>` is the whole point of the message; as bare words it is a dead
 * end, so the address rides along in brackets.
 */
export function plainText(html: string): string {
  /*
   * A `<pre>` is already laid out, and the collapse below flattened it: a
   * receipt arrived as one line from the shop's name to the total. Each one is
   * lifted out first and put back as it was.
   */
  const kept: string[] = [];
  const lifted = html.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi,
    (_all, body) => {
      kept.push(body.replace(/<[^>]+>/g, ""));
      return `<p>\uE000${kept.length - 1}\uE000</p>`;
    },
  );
  return (
    lifted
      // Before anything: a stylesheet or a <head> would otherwise survive tag
      // stripping as a paragraph of CSS.
      .replace(/<head[\s\S]*?<\/head>|<style[\s\S]*?<\/style>/gi, "")
      /*
       * A newline in the markup is a space, not a line break.
       *
       * These templates wrap their source at eighty columns, and reading
       * the newlines as breaks put them in the message: "This link is
       * private to you — treat it⏎like a bill in the post." Collapsed
       * first, so the only breaks left are the ones `<br>` and the block
       * tags below put there on purpose.
       */
      .replace(/\s*\n\s*/g, " ")
      .replace(
        /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
        (_all, href: string, label: string) => {
          const words = label.replace(/<[^>]+>/g, "").trim();
          return !words || words === href ? href : `${words} (${href})`;
        },
      )
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<(br|hr)\b[^>]*>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|tr|li|table|dd|dl)>/gi, "\n\n")
      .replace(/<\/dt>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/[^\n]+/g, unescapeHtml)
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      // Back go the laid-out blocks, spaces and all, after the tidying that
      // would have closed up their columns.
      .replace(/\uE000(\d+)\uE000/g, (_all, i: string) =>
        unescapeHtml(kept[Number(i)] ?? "").replace(/^\n+|\s+$/g, ""),
      )
  );
}

function unescapeHtml(text: string): string {
  return (
    text
      // The five `escapeHtml` writes, and the space that is not a space.
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      // Last, or an escaped `&lt;` written as `&amp;lt;` would come out as a
      // tag rather than as the four characters somebody typed.
      .replace(/&amp;/g, "&")
  );
}

/**
 * A header a stranger wrote, on its way into somebody's mail server.
 *
 * A carriage return or a newline inside a header value ends that header and
 * begins another — the oldest trick in SMTP. It matters here because one of
 * these headers is not ours: the CRM's public form puts whatever address a
 * visitor typed into `Reply-To`, so that hitting reply on an enquiry writes
 * back to the person who sent it. The check at that call site is that the
 * string contains an `@`, which `me@example.com\r\nBcc: everyone@…` passes.
 *
 * Both adapters hand `headers` straight to somebody else — Resend as JSON,
 * nodemailer to its own encoder — and both of them probably cope. "Probably
 * cope" is not a thing to build a public endpoint on, and the fix belongs
 * here rather than at each caller: every message in the product goes through
 * this one door, and the next caller to trust its input will not read this
 * comment.
 *
 * Dropped rather than stripped. A header value with a newline in it is not a
 * header anybody meant to send, and quietly delivering the first half of
 * somebody's attempt is worse than delivering none of it.
 */
function safeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      console.error(
        `[email] dropped a header with a line break in it: ${name}`,
      );
      continue;
    }
    clean[name] = value;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * The subject is a header too, and the same trick works on it.
 *
 * Every subject in the product is written by the product, so this is the belt
 * rather than the braces — but a subject carrying a form's own name is one
 * template away, and that name comes from whoever set the form up.
 */
function safeSubject(subject: string): string {
  return subject.replace(/[\r\n]+/g, " ").trim();
}

export interface EmailAdapter {
  send(msg: EmailMessage): Promise<void>;
}

class ResendAdapter implements EmailAdapter {
  constructor(
    private key: string,
    private from: string,
  ) {}

  async send(m: EmailMessage) {
    const headers = safeHeaders(m.headers);
    const res = await send("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.key}`,
        "content-type": "application/json",
        ...(m.idempotencyKey ? { "idempotency-key": m.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: m.from ?? this.from,
        to: m.to,
        subject: safeSubject(m.subject),
        html: m.html,
        text: m.text ?? plainText(m.html),
        ...(headers ? { headers } : {}),
      }),
    });
    if (res.ok) return;
    const said = await res.text();
    /*
     * The key was used before, by a request that was not word for word this
     * one. The first was accepted — that is the only way the key is known — so
     * the letter is with the customer already. What differs is what changed in
     * between, like the balance after a part-payment, and a second copy saying
     * so is exactly the duplicate the key is there to stop.
     */
    if (
      res.status === 409 &&
      m.idempotencyKey &&
      said.includes("invalid_idempotent_request")
    ) {
      return;
    }
    throw new Error(`resend send failed: ${res.status} ${said}`);
  }
}

/**
 * How long a mail server may keep somebody waiting, in milliseconds.
 *
 * nodemailer's own limits are two minutes to connect, thirty seconds for the
 * greeting and ten minutes of silence on the socket. Mail is sent from
 * requests and jobs that are waiting on it, and one stuck for ten minutes
 * holds whatever it was holding for ten minutes. All three are well under
 * the minute Postgres lets a transaction sit idle, so a send that is still
 * made inside one fails on its own before the transaction is killed.
 */
const SMTP_DEADLINES = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
};

class SmtpAdapter implements EmailAdapter {
  // Not judged by mayRelayTo: this host is set in the environment by whoever
  // runs the server, not typed into the app.
  private transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: Number(process.env.SMTP_PORT ?? 587) === 465,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
    ...SMTP_DEADLINES,
  });

  async send(m: EmailMessage) {
    const headers = safeHeaders(m.headers);
    await this.transport.sendMail({
      from: m.from ?? process.env.EMAIL_FROM,
      to: m.to,
      subject: safeSubject(m.subject),
      html: m.html,
      text: m.text ?? plainText(m.html),
      ...(headers ? { headers } : {}),
    });
  }
}

/**
 * A mail server somebody configured, rather than the one in the environment.
 *
 * Bulk marketing and transactional mail want different senders — a campaign
 * that draws complaints must not damage the reputation carrying password
 * resets — so a module can send through a server of its own. The library stays
 * here rather than being installed a second time in the module, because two
 * copies of a mail client is two places for a business's mail to break.
 */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  requireTLS?: boolean;
  ignoreTLS?: boolean;
  /** The HELO name, where a server insists on a fully qualified one. */
  name?: string;
  auth?: { user: string; pass: string };
  pool?: boolean;
  maxConnections?: number;
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
  tls?: { rejectUnauthorized: boolean };
}

export function smtpAdapter(config: SmtpConfig): EmailAdapter {
  // A server configured on a screen keeps the limits set there.
  const transport = nodemailer.createTransport({
    ...config,
    connectionTimeout:
      config.connectionTimeout ?? SMTP_DEADLINES.connectionTimeout,
    greetingTimeout: config.greetingTimeout ?? SMTP_DEADLINES.greetingTimeout,
    socketTimeout: config.socketTimeout ?? SMTP_DEADLINES.socketTimeout,
  });
  return {
    async send(m: EmailMessage) {
      // Through the same two guards as the built-in adapters. This one went
      // round both, and it is the adapter a *module* configures — the one
      // whose subject and headers are likeliest to carry something somebody
      // else typed.
      const headers = safeHeaders(m.headers);
      await transport.sendMail({
        from: m.from ?? process.env.EMAIL_FROM,
        to: m.to,
        subject: safeSubject(m.subject),
        html: m.html,
        text: m.text ?? plainText(m.html),
        ...(headers ? { headers } : {}),
      });
    },
  };
}

/**
 * Whether a configured server actually answers, before anything depends on it.
 *
 * The whole reason a connection is set on a screen rather than in a file:
 * somebody finds out they typed the password wrong now, rather than when
 * eleven thousand messages fail to go.
 *
 * Throws with the provider's own words. "authentication failed" and
 * "connection refused" send somebody to two different places, and a single
 * "could not connect" sends them to neither.
 */
export async function verifySmtp(config: SmtpConfig): Promise<void> {
  await nodemailer.createTransport(config).verify();
}

/** No mail configured: log instead of throwing, so jobs never crash a boot. */
class NoopAdapter implements EmailAdapter {
  async send(m: EmailMessage) {
    console.warn(`[email] no adapter configured, dropping mail to ${m.to}`);
  }
}

/**
 * Whether this instance can actually send mail.
 *
 * A self-hosted instance may have no mail configured at all, and a password
 * reset that silently posts into a NoopAdapter would leave the only
 * administrator locked out with a screen telling them to check their inbox.
 * The sign-in page asks this so it can offer the truth instead.
 */
/**
 * What to tell somebody when there is no mail server, in one place.
 *
 * It was written out five times and it named the wrong screen every time:
 * "connect one under Settings → Connections". Connections **reports** whether
 * mail is working and cannot set it — mail is part of how the instance is
 * deployed, and lives in the environment file beside the database URL. So the
 * product sent whoever read it to a screen that could not do the thing, which
 * is worse than saying nothing.
 *
 * One string because five would drift, and because the day mail does get a
 * screen this is the single line to change.
 */
export const NO_MAIL_SERVER =
  "no mail server is connected — it is set on the server, and Settings → Connections says whether it took";

export function mailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY || process.env.SMTP_HOST);
}

/**
 * Who the platform itself writes as, which is not who the business writes as.
 *
 * Two kinds of mail leave an instance and they want opposite things.
 *
 * A business's own mail — an invoice, a quote, a booking confirmation — comes
 * from that business, and a customer replying to it must reach a person. A
 * no-reply invoice is a customer holding a question about money with nowhere
 * to put it, and it is the one message where a reply is the point.
 *
 * The platform's own mail is the other case. A password reset, an address
 * confirmation, an invitation: nobody should reply to these, and on a hosted
 * instance a reply lands in whichever inbox happens to own the sending
 * address rather than with support. So they are sent from `EMAIL_SYSTEM_FROM`
 * where one is set, and `EMAIL_REPLY_TO` points anybody who replies anyway at
 * an address that is read.
 *
 * Both are optional and both fall back to `EMAIL_FROM`, so an instance that
 * sets neither behaves exactly as it did — which is every self-hosted
 * instance until its owner decides otherwise.
 */
export function systemFrom(): string | undefined {
  // Empty is unset. `EMAIL_SYSTEM_FROM=` in an env file is a blank string,
  // and a blank From is a message every mail server refuses.
  return process.env.EMAIL_SYSTEM_FROM?.trim() || process.env.EMAIL_FROM;
}

/** Where a reply to the platform's own mail should go, if anywhere. */
export function systemReplyTo(): Record<string, string> {
  const to = process.env.EMAIL_REPLY_TO?.trim();
  return to ? { "reply-to": to } : {};
}

export function emailAdapter(): EmailAdapter {
  if (process.env.RESEND_API_KEY) {
    return new ResendAdapter(
      process.env.RESEND_API_KEY,
      process.env.EMAIL_FROM ?? "sentrello@localhost",
    );
  }
  if (process.env.SMTP_HOST) return new SmtpAdapter();
  return new NoopAdapter();
}
