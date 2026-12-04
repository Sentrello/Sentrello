import { and, db, eq, isNull } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { creditFor } from "@sentrello/db/credit";
import { asTextOrNothing } from "@sentrello/db/request-values";
import type { EmailMessage } from "@sentrello/email";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { callerKey, rateLimit, timingSafeEqual } from "@sentrello/module-sdk";
import { newToken } from "./lists";
import { eraseSubscriberRecord, subscriberDataFor } from "./personal-data";
import { esc, page } from "./public";
import { privacyRequests, subscribers } from "./schema";
import { fromHeader, settingsFor } from "./sending";
import { transactionalMail } from "./smtp";

/**
 * What Settings → Privacy has been promising: a subscriber can see what is
 * held about them and have it erased, from the footer of any message, with no
 * account.
 *
 * **Why a second token rather than the one already in the footer.** The
 * subscriber's own token already does one public job — unsubscribing — and it
 * already travels inside every click and view tracking link in every
 * campaign sent, which is more exposure than a credential that can export or
 * destroy a record should have. Reading or erasing somebody's record needs a
 * credential nobody has seen forwarded, screenshotted or logged by a link
 * scanner along the way.
 *
 * So the flow is two steps, the second one gated behind the subscriber's own
 * inbox: the footer link identifies *who is asking*, the same way the
 * unsubscribe link already does; asking for a copy or a deletion mails a
 * fresh, single-use, hashed-at-rest token to the address on file, and only
 * that link — clicked from that inbox — releases or destroys anything. A
 * stranger holding the footer link can start a request; they cannot finish
 * one.
 */

/** The test's hand on the wire, the way `deliverForTest` is transactional's. */
let mailOverride: ((msg: EmailMessage) => Promise<void>) | null = null;
export function privacyMailForTest(
  fn: ((msg: EmailMessage) => Promise<void>) | null,
) {
  mailOverride = fn;
}

/**
 * SHA-256 of the confirmation token, hex — what the database keeps.
 *
 * Plain SHA-256, not Argon2id: the token is 32 hex characters of `crypto`
 * randomness, so there is nothing about it worth slowing a guess of. A stolen
 * backup holds a hash of a 128-bit value it cannot work backwards from.
 */
function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token, "utf8").digest("hex");
}

const HOUR = 3_600_000;

/**
 * A confirmation request that can still be used, or nothing.
 *
 * The indexed lookup already matched by hash; this re-checks it in constant
 * time so the comparison the security rests on is ours, not the planner's.
 * Expired, already used and never-existed all answer identically: a stranger
 * probing the space of tokens learns nothing from the response.
 */
async function liveRequest(token: string) {
  const hash = hashToken(token);
  const [row] = await db
    .select()
    .from(privacyRequests)
    .where(eq(privacyRequests.tokenHash, hash))
    .limit(1);
  const valid =
    row !== undefined &&
    timingSafeEqual(hash, row.tokenHash) &&
    !row.confirmedAt &&
    row.expiresAt.getTime() > Date.now();
  return valid ? row : undefined;
}

function slowDown(c: RouteContext) {
  return c.html(
    page("Slow down", "<h1>Slow down a moment</h1><p>Try again shortly.</p>"),
    429,
  );
}

function expired(c: RouteContext) {
  return c.html(
    page(
      "Link expired",
      "<h1>This link is no longer valid</h1><p>It may have already been used, or it has expired. Ask again from the link at the foot of a message.</p>",
    ),
    404,
  );
}

async function subscriberByToken(token: string) {
  const [person] = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.token, token))
    .limit(1);
  return person;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (value instanceof Date) return esc(value.toISOString());
  if (typeof value === "object") return esc(JSON.stringify(value));
  return esc(String(value));
}

async function sendPrivacyConfirmation(args: {
  organizationId: string;
  to: string;
  kind: "export" | "erase";
  token: string;
  businessName: string;
}): Promise<void> {
  // A relative link means nothing in an inbox, and the request's own origin
  // is whatever Host the caller sent. No address configured, no message: the
  // same silence as a mail server that is down.
  const base = configuredBaseUrl();
  if (!base) {
    console.warn(
      "[newsletter] no instance address is set, so a privacy confirmation was not sent",
    );
    return;
  }
  const settings = await settingsFor(args.organizationId);
  const url = `${base}/newsletter/privacy/confirm/${args.token}`;
  const ask =
    args.kind === "export"
      ? "see a copy of what is held about you"
      : "have your record deleted";
  const button = args.kind === "export" ? "Show me" : "Delete my record";

  const html = `<!doctype html><html><body style="font:16px/1.6 system-ui,sans-serif">
<p>Somebody — we hope you — asked ${esc(args.businessName)} to let you ${ask}.</p>
<p><a href="${url}" style="display:inline-block;padding:.6rem 1.1rem;background:#2a807b;
  color:#fff;border-radius:.375rem;text-decoration:none">${button}</a></p>
<p style="opacity:.7;font-size:.9rem">This link works once, and expires in an hour. If it
was not you, ignore it and nothing will happen.${
    settings.businessAddress ? `<br>${esc(settings.businessAddress)}` : ""
  }</p>
</body></html>`;

  const msg: EmailMessage = {
    to: args.to,
    subject:
      args.kind === "export"
        ? `Confirm: what ${args.businessName} holds about you`
        : `Confirm: delete your record with ${args.businessName}`,
    html,
    from: fromHeader(settings.fromName, settings.fromEmail),
  };

  try {
    if (mailOverride) await mailOverride(msg);
    else {
      // The platform's mail, or one of this module's own servers if that is
      // all this business has — asking the platform alone meant a business
      // sending through its own server could not answer a data-subject
      // request at all, on the page that promises it a link.
      const mail = await transactionalMail(
        args.organizationId,
        settings.fromEmail ?? null,
      );
      if (mail) await mail.send(msg);
    }
  } catch (err) {
    // A request must not fail because the mail did not go; it fails silently
    // instead, same as the double opt-in confirmation, and the subscriber
    // tries again from the footer link.
    console.warn(
      `[newsletter] could not send the privacy confirmation to ${args.to}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export function registerNewsletterPrivacy(
  ctx: ModuleContext,
  businessName: (organizationId: string) => Promise<string>,
) {
  /** The landing page from the footer link: who is asking, and for what. */
  ctx.app.get("/newsletter/privacy/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const person = await subscriberByToken(token);
    if (!person) return c.notFound();

    const settings = await settingsFor(person.organizationId);
    const business = await businessName(person.organizationId);

    const buttons = [
      settings.allowExport
        ? `<form method="post" action="/newsletter/privacy/${esc(token)}">
  <input type="hidden" name="action" value="export">
  <p><button type="submit">Email me a copy of what you hold</button></p>
</form>`
        : "",
      settings.allowWipe
        ? `<form method="post" action="/newsletter/privacy/${esc(token)}">
  <input type="hidden" name="action" value="erase">
  <p><button type="submit">Delete my record</button></p>
</form>`
        : "",
    ]
      .filter(Boolean)
      .join("");

    return c.html(
      page(
        `Your data — ${business}`,
        `<h1>Your data</h1>
<p class="muted">${esc(person.email)}</p>
<p>Either of these mails a link to that address to confirm — nothing happens
until you follow it.</p>
${
  buttons ||
  `<p class="muted">${esc(business)} has not enabled self-service for this. Reply to any of its messages and ask.</p>`
}
<p class="muted"><a href="/newsletter/unsubscribe/${esc(token)}">Manage what you receive</a></p>`,
        { credit: await creditFor(person.organizationId, true) },
      ),
    );
  });

  /** Starts a request: mails a fresh, single-use link to the address on file. */
  ctx.app.post("/newsletter/privacy/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const person = await subscriberByToken(token);
    if (!person) return c.notFound();

    // Two limits: by caller, because this is the open internet, and by the
    // subscriber themselves, because the cost of a request here is a mail to
    // somebody's inbox and a business's address should not be usable to spam
    // its own reader with confirmation links.
    const byCaller = rateLimit(
      `newsletter:privacy:${callerKey(c)}`,
      10,
      60_000,
    );
    const bySubscriber = rateLimit(
      `newsletter:privacy:sub:${person.id}`,
      5,
      HOUR,
    );
    if (!byCaller.allowed || !bySubscriber.allowed) {
      return c.html(
        page(
          "Slow down",
          "<h1>Slow down a moment</h1><p>Try again shortly.</p>",
        ),
        429,
      );
    }

    const form = await c.req.formData().catch(() => null);
    const action = asTextOrNothing(form?.get("action"), "action") ?? "";
    if (action !== "export" && action !== "erase") {
      return c.html(page("Choose one", "<h1>Choose one</h1>"), 400);
    }

    const settings = await settingsFor(person.organizationId);
    const allowed =
      action === "export" ? settings.allowExport : settings.allowWipe;
    if (!allowed) {
      // Said outright rather than answered as if the request were accepted:
      // a business that has switched this off has decided, and pretending
      // otherwise would be exactly the false assurance this exists to fix.
      return c.html(
        page(
          "Not available",
          `<h1>Not available here</h1><p>${esc(
            await businessName(person.organizationId),
          )} has not turned this on. Reply to any of its messages and ask directly.</p>`,
        ),
        403,
      );
    }

    const confirmToken = newToken();
    await db.insert(privacyRequests).values({
      organizationId: person.organizationId,
      subscriberId: person.id,
      kind: action,
      tokenHash: hashToken(confirmToken),
      expiresAt: new Date(Date.now() + HOUR),
    });

    await sendPrivacyConfirmation({
      organizationId: person.organizationId,
      to: person.email,
      kind: action,
      token: confirmToken,
      businessName: await businessName(person.organizationId),
    });

    return c.html(
      page(
        "Check your email",
        `<h1>Check your email</h1>
<p>A link is on its way to ${esc(person.email)}. Open it within the hour and press
the button on the page it opens, and ${action === "export" ? "you will see what is held about you" : "your record is gone"}.</p>
<p class="muted">Nothing happens until you do.</p>`,
        { credit: await creditFor(person.organizationId, true) },
      ),
    );
  });

  /**
   * The link in that mail draws a button and changes nothing.
   *
   * It used to do the work on the GET, and a GET in an email is fetched by
   * things that are not the person — Outlook Safe Links, Proofpoint, Gmail's
   * prefetch. A scanner opening the link used it up, so the person found it
   * dead; worse, for an erasure, the scanner was the one who erased. The POST
   * behind the button does the work, the way the newsletter confirmation does.
   */
  ctx.app.get("/newsletter/privacy/confirm/:token", async (c: RouteContext) => {
    const token = c.req.param("token") ?? "";
    const limited = rateLimit(
      `newsletter:privacy:confirm:${callerKey(c)}`,
      20,
      60_000,
    );
    if (!limited.allowed) return slowDown(c);
    const row = await liveRequest(token);
    if (!row) return expired(c);
    const action =
      row.kind === "export" ? "Show me what you hold" : "Delete my record";
    return c.html(
      page(
        "Confirm",
        `<h1>${row.kind === "export" ? "See what is held about you" : "Delete your record"}</h1>
<form method="post" action="/newsletter/privacy/confirm/${esc(token)}">
  <p><button type="submit">${action}</button></p>
</form>`,
        { credit: await creditFor(row.organizationId, true) },
      ),
    );
  });

  /** The button: the only thing that actually releases or destroys anything. */
  ctx.app.post(
    "/newsletter/privacy/confirm/:token",
    async (c: RouteContext) => {
      const token = c.req.param("token") ?? "";

      const limited = rateLimit(
        `newsletter:privacy:confirm:${callerKey(c)}`,
        20,
        60_000,
      );
      if (!limited.allowed) return slowDown(c);

      const found = await liveRequest(token);
      if (!found) return expired(c);
      /*
       * Used up in the same statement that checks it is unused, so two presses
       * racing each other cannot both get through.
       */
      const [row] = await db
        .update(privacyRequests)
        .set({ confirmedAt: new Date() })
        .where(
          and(
            eq(privacyRequests.id, found.id),
            isNull(privacyRequests.confirmedAt),
          ),
        )
        .returning();
      if (!row) return expired(c);

      const [person] = await db
        .select()
        .from(subscribers)
        .where(
          and(
            eq(subscribers.id, row.subscriberId),
            eq(subscribers.organizationId, row.organizationId),
          ),
        )
        .limit(1);
      if (!person) return c.notFound();

      const business = await businessName(row.organizationId);

      if (row.kind === "export") {
        const records = await subscriberDataFor(
          row.organizationId,
          person.email,
        );
        const sections = records
          .map(
            (r) => `<section style="margin-bottom:1.5rem">
<h2 style="font-size:1.05rem;margin-bottom:.2rem">${esc(r.kind)}</h2>
${r.reference ? `<p class="muted">${esc(r.reference)}</p>` : ""}
<dl>${Object.entries(r.data)
              .map(
                ([k, v]) =>
                  `<dt style="font-weight:600;margin-top:.3rem">${esc(k)}</dt><dd>${formatValue(v)}</dd>`,
              )
              .join("")}</dl>
</section>`,
          )
          .join("");

        return c.html(
          page(
            `What we hold about you — ${business}`,
            `<h1>What ${esc(business)} holds about you</h1>
<p class="muted">${esc(person.email)} · generated ${new Date().toISOString()}</p>
${sections || '<p class="muted">Nothing is held beyond the address itself.</p>'}`,
            { credit: await creditFor(row.organizationId, true) },
          ),
        );
      }

      const outcome = await eraseSubscriberRecord(
        row.organizationId,
        person.email,
      );
      return c.html(
        page(
          `Done — ${business}`,
          `<h1>Your record has been deleted</h1>
<h2 style="font-size:1rem">Removed</h2>
<ul>${outcome.removed.map((r) => `<li>${esc(r)}</li>`).join("") || "<li>Nothing was held.</li>"}</ul>
${
  outcome.kept.length
    ? `<h2 style="font-size:1rem">Kept, and why</h2>
<ul>${outcome.kept.map((k) => `<li><strong>${esc(k.what)}</strong> — ${esc(k.why)}</li>`).join("")}</ul>`
    : ""
}`,
          { credit: await creditFor(row.organizationId, true) },
        ),
      );
    },
  );
}
