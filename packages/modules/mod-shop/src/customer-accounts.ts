import { and, db, eq, gt, lt, schema } from "@sentrello/db";
import { baseUrl, configuredBaseUrl } from "@sentrello/db/base-url";
import { creditFor } from "@sentrello/db/credit";
import { contactHasEmail } from "@sentrello/db/crm";
import { putAway } from "@sentrello/db/modules";
import { businessIdentity, ensurePortalToken } from "@sentrello/db/portal";
import { asText } from "@sentrello/db/text-columns";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  callerKey,
  corsHeaders,
  maySignIn,
  originAllowed,
  rateLimit,
} from "@sentrello/module-sdk";
import { shopLogo } from "./media";
import { accountUrlFor } from "./orders";
import { publicShop } from "./public-shop";
import { shopCustomerSessions, shopCustomers } from "./schema";
import { settingsFor } from "./settings";
import { confirmAccountPage, html } from "./storefront-pages";

/**
 * A customer's own account with this shop.
 *
 * Not a user of this software, and kept apart from them on purpose — see the
 * note on the table. The short version: a customer must never be able to do
 * anything a member of staff can, and a separate session makes that structural
 * rather than a rule somebody has to remember on every route ever written.
 *
 * Everything here answers to one customer about their own things. There is no
 * route that takes an id belonging to somebody else, which is the only way to
 * be sure one cannot be reached.
 */

/** Long enough that guessing is not a strategy. */
const SESSION_DAYS = 60;
const COOKIE = "sentrello_shop_customer";

/** Five goes a minute at signing in, per address. Generous, and not unlimited. */
const TRIES = 5;
const TRY_WINDOW_MS = 60_000;

/** How long the link in a confirmation email works for. */
const CONFIRM_HOURS = 48;

/**
 * And the same at signing *up*, which had none at all.
 *
 * Sign-in was limited and sign-up, the route beside it, was not — so the
 * cheaper thing to abuse was the one that writes. Every unauthenticated POST
 * cost a password hash, a customer row and a CRM contact, and the contact is
 * the part that matters: a shop's contact list is the thing its owner reads
 * every morning, and filling it from a script needs no account and no card.
 *
 * Deliberately the same numbers and the same key, so a burst cannot simply
 * move from one route to the other. One counter for "this caller is trying
 * accounts", whichever door they are trying.
 */

/** One counter for both doors, so a burst cannot move between them. */
function accountTries(c: RouteContext): string {
  return `shop-customer:${callerKey(c)}`;
}

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * The session cookie.
 *
 * `HttpOnly` so a script cannot read it, `Secure` so it never crosses plain
 * HTTP, and `SameSite=Lax` — not `None`. The shop's website is on the same site
 * as the instance, which is the condition for offering accounts at all, so the
 * ordinary setting is the one that works. Anything looser would be relaxing a
 * defence nothing needs relaxed.
 *
 * No `Domain`: the cookie belongs to the instance and is sent to the instance.
 * Widening it to the parent would hand it to every subdomain, including any the
 * shop later points somewhere else.
 */
function cookieFor(token: string, secure: boolean): string {
  const parts = [
    `${COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_DAYS * 24 * 3600}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function clearedCookie(secure: boolean): string {
  const parts = [
    `${COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function tokenFrom(c: RouteContext): string {
  const raw = c.req.header("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) return rest.join("=");
  }
  return "";
}

export type SignedInCustomer = {
  id: string;
  organizationId: string;
  contactId: string | null;
  email: string;
  name: string | null;
  /** Whether the inbox has answered. Nothing is matched by address until it has. */
  confirmed: boolean;
};

/**
 * Who is asking, or nobody.
 *
 * The session is read by its hash, so the value in the cookie never appears in
 * this database. An expired row is refused and removed rather than left to be
 * refused again every time.
 */
export async function customerFrom(
  c: RouteContext,
  orgId: string,
): Promise<SignedInCustomer | null> {
  const token = tokenFrom(c);
  if (!token) return null;

  const [row] = await db
    .select({
      customer: shopCustomers,
      sessionId: shopCustomerSessions.id,
    })
    .from(shopCustomerSessions)
    .innerJoin(
      shopCustomers,
      eq(shopCustomers.id, shopCustomerSessions.customerId),
    )
    .where(
      and(
        eq(shopCustomerSessions.tokenHash, await hashToken(token)),
        gt(shopCustomerSessions.expiresAt, new Date()),
        // The shop being asked, not whichever shop issued it. One instance can
        // hold more than one business.
        eq(shopCustomers.organizationId, orgId),
      ),
    )
    .limit(1);

  if (!row) return null;
  return {
    id: row.customer.id,
    organizationId: row.customer.organizationId,
    contactId: row.customer.contactId,
    email: row.customer.email,
    name: row.customer.name,
    confirmed: row.customer.emailConfirmedAt !== null,
  };
}

/**
 * The CRM contact this customer is, made if the shop has not met them.
 *
 * Every address on the record, folded on both sides — the shared condition,
 * not a fourth spelling of it. Somebody signing up with the work address they
 * bought from once, or with the address their duplicate record was merged in
 * under, is the contact the business already has.
 */
async function contactFor(
  orgId: string,
  email: string,
  name: string | null,
): Promise<string | null> {
  const [existing] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(eq(schema.contacts.organizationId, orgId), contactHasEmail(email)),
    )
    .limit(1);
  if (existing) {
    // Signing up here is not the only door: a walk-in who bought as a guest
    // or a subscriber may already be this contact, and may not have a
    // portal token yet either.
    await ensurePortalToken(existing);
    return existing.id;
  }

  const [first, ...rest] = (name ?? "").trim().split(/\s+/);
  const firstName = first || email.split("@")[0] || "Customer";
  const lastName = rest.join(" ");
  const [made] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      // The display name is always written as first + last, which is the rule
      // the column carries — not something each caller invents its own way.
      name: [firstName, lastName].filter(Boolean).join(" "),
      firstName,
      lastName: lastName || null,
      email,
      kind: "customer",
    })
    .returning();
  // Never a quiet `null`: that is the answer for "the shop has no CRM contact
  // for this person", and an insert that came back empty is not that.
  if (!made) throw new Error("contact insert returned no row");
  await ensurePortalToken(made);
  return made.id;
}

/**
 * May this website hold a signed-in customer at all?
 *
 * Two conditions, both in the module SDK so one answer serves every module: the
 * shop listed the site, and the site is on the same domain as the instance. A
 * refusal says which failed, because a shop setting this up and getting nothing
 * needs to know whether it forgot to list the site or put it on the wrong
 * domain.
 */
export async function gateFor(c: RouteContext) {
  const found = await publicShop(c);
  if (!found) return null;
  const settings = await settingsFor(found.orgId);
  /*
   * Strict even on a read, and this is the case that rule is for.
   *
   * A signed-in customer's cookie travels with these, so a reply to a site
   * that is not on the list is somebody else's account read out to it. The
   * method says nothing useful here — a credentialed GET is exactly what CORS
   * exists to stop.
   */
  const decision = originAllowed(
    c.req.header("origin"),
    settings.allowedOrigins,
    "write",
    c.req.url,
  );
  const may = maySignIn(c.req.header("origin"), baseUrl(), decision.allowed);
  return {
    orgId: found.orgId,
    may,
    /*
     * Credentials, and only for the one origin that asked. The wildcard is
     * forbidden with credentials by the specification anyway, and would be the
     * wrong answer if it were not.
     */
    headers: {
      ...corsHeaders(decision.echo),
      ...(decision.echo ? { "access-control-allow-credentials": "true" } : {}),
    },
    secure: baseUrl().startsWith("https://"),
  };
}

export function registerCustomerAccounts(ctx: ModuleContext) {
  /** The preflight, without which a browser sends none of this. */
  ctx.app.options("/api/shop/account/*", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.body(null, 403);
    return c.body(null, 204, allowed.headers);
  });

  /**
   * Making an account.
   *
   * The password rule is length and nothing else. NIST SP 800-63B is explicit
   * that demanding a capital, a digit and a symbol makes passwords worse —
   * people produce `Password1!` and reuse it — and that length is what helps.
   * The same rule the rest of this product uses, for the same reason.
   */
  ctx.app.post("/api/shop/account/sign-up", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();
    /*
     * A shop that is shut takes no new customers either.
     *
     * The rest of this surface stays open on purpose — an account somebody
     * already holds is theirs, and reading their own orders after the shop closes
     * is the same promise a receipt makes. Creating one is not: it writes a
     * customer row and a CRM contact into a business that has just taken the
     * section out of its own sidebar, which is the harm the published page names
     * about orders. Only a deliberate "off": a module nobody has set up yet is
     * unchanged.
     */
    if (await putAway(allowed.orgId, "shop")) return c.notFound();
    if (!allowed.may.ok) {
      return c.json({ error: allowed.may.reason }, 403, allowed.headers);
    }

    /*
     * No mail, no account. The account only becomes the customer's through the
     * link in its email, so without a way to send that email every sign-up made
     * a row that could never be confirmed — a customer told "check your inbox"
     * for a message that was never coming. Refused before anything is written,
     * and `GET /api/shop/account` says the same up front so a storefront can
     * leave the form out instead of offering one that cannot finish.
     */
    if (!signUpOpen()) {
      return c.json(
        { error: SIGN_UP_CLOSED, signUpOpen: false },
        503,
        allowed.headers,
      );
    }

    const limited = rateLimit(accountTries(c), TRIES, TRY_WINDOW_MS);
    if (!limited.allowed) {
      return c.json({ error: "too many attempts" }, 429, allowed.headers);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const email = asText(body.email, "email").trim().toLowerCase();
    const password = asText(body.password, "password");
    const name = asText(body.name, "name").trim() || null;

    if (!email.includes("@")) {
      return c.json(
        { error: "an email address is needed" },
        400,
        allowed.headers,
      );
    }
    if (password.length < 12) {
      return c.json(
        { error: "a password of at least 12 characters" },
        400,
        allowed.headers,
      );
    }

    const [already] = await db
      .select({
        id: shopCustomers.id,
        confirmedAt: shopCustomers.emailConfirmedAt,
      })
      .from(shopCustomers)
      .where(
        and(
          eq(shopCustomers.organizationId, allowed.orgId),
          eq(shopCustomers.email, email),
        ),
      )
      .limit(1);
    if (already?.confirmedAt) {
      /*
       * Said plainly, which is a deliberate choice and not an oversight.
       *
       * Hiding it would mean a shop's own customer cannot be told why their
       * sign-up did nothing — and anybody can learn the same fact from the
       * sign-in form regardless. What is protected instead is the password: a
       * wrong one and an unknown address are answered identically below.
       */
      return c.json(
        { error: "there is already an account for that address" },
        409,
        allowed.headers,
      );
    }

    /*
     * Nothing about this request proves the address belongs to whoever typed
     * it, so the account is tied to nothing yet.
     *
     * It used to be linked at once to the CRM contact with that address, and
     * from there to every order placed with it, every subscription and the
     * `/account/` page — so a stranger who knew a customer's email could make
     * an account and read, cancel and open all of it. Found 10 October 2026.
     * The link in the email is what connects it, and only for somebody who
     * also knows the password chosen here: a confirmation link sent to an
     * inbox that never asked for one is not enough to hand the account to
     * whoever did.
     *
     * An address with an unconfirmed account is taken over by the next
     * sign-up rather than refused. Unconfirmed, it holds nothing, so nothing is
     * lost — and refusing would let anybody keep a customer out of their own
     * shop by signing up first.
     */
    const confirmToken = newToken();
    const confirming = {
      name,
      passwordHash: await Bun.password.hash(password),
      confirmTokenHash: await hashToken(confirmToken),
      confirmExpiresAt: new Date(Date.now() + CONFIRM_HOURS * 3600_000),
    };
    let made: { id: string; email: string; name: string | null } | undefined;
    if (already) {
      await db
        .delete(shopCustomerSessions)
        .where(eq(shopCustomerSessions.customerId, already.id));
      [made] = await db
        .update(shopCustomers)
        .set(confirming)
        .where(eq(shopCustomers.id, already.id))
        .returning();
    } else {
      [made] = await db
        .insert(shopCustomers)
        .values({ organizationId: allowed.orgId, email, ...confirming })
        .returning();
    }
    if (!made) throw new Error("the account was not created");

    const confirmationSent = await sendConfirmation(
      allowed.orgId,
      email,
      confirmToken,
    );

    const token = await startSession(made.id);
    c.header("set-cookie", cookieFor(token, allowed.secure));
    return c.json(
      {
        customer: { email: made.email, name: made.name, confirmed: false },
        confirmationSent,
      },
      201,
      allowed.headers,
    );
  });

  /**
   * The link in the confirmation email: a page with a password box.
   *
   * The GET writes nothing, because mail scanners open every link in a message
   * before the person does. The password is asked again so that a link landing
   * in an inbox that never signed up — somebody else typed the address — cannot
   * be pressed into handing that somebody the account.
   */
  ctx.app.get("/api/shop/account/confirm/:token", async (c: RouteContext) => {
    const found = await pendingFor(c.req.param("token") ?? "");
    return confirmReply(c, found, found ? "ask" : "gone");
  });

  ctx.app.post("/api/shop/account/confirm/:token", async (c: RouteContext) => {
    const limited = rateLimit(accountTries(c), TRIES, TRY_WINDOW_MS);
    if (!limited.allowed) {
      return c.text("Too many attempts. Try again in a minute.", 429);
    }
    const found = await pendingFor(c.req.param("token") ?? "");
    if (!found) return confirmReply(c, null, "gone");

    const form = await c.req.formData().catch(() => null);
    const password = asText(form?.get("password") ?? "", "password");
    const right = await Bun.password
      .verify(password, found.passwordHash)
      .catch(() => false);
    if (!right) return confirmReply(c, found, "wrong", 401);

    const [confirmed] = await db
      .update(shopCustomers)
      .set({
        emailConfirmedAt: new Date(),
        confirmTokenHash: null,
        confirmExpiresAt: null,
        contactId: await contactFor(
          found.organizationId,
          found.email,
          found.name,
        ),
      })
      .where(
        and(
          eq(shopCustomers.id, found.id),
          eq(shopCustomers.confirmTokenHash, found.confirmTokenHash ?? ""),
        ),
      )
      .returning({ id: shopCustomers.id });
    if (!confirmed) return confirmReply(c, null, "gone");
    return confirmReply(c, found, "done");
  });

  ctx.app.post("/api/shop/account/sign-in", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();
    if (!allowed.may.ok) {
      return c.json({ error: allowed.may.reason }, 403, allowed.headers);
    }

    const limited = rateLimit(accountTries(c), TRIES, TRY_WINDOW_MS);
    if (!limited.allowed) {
      return c.json({ error: "too many attempts" }, 429, allowed.headers);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const email = asText(body.email, "email").trim().toLowerCase();
    const password = asText(body.password, "password");

    const [customer] = await db
      .select()
      .from(shopCustomers)
      .where(
        and(
          eq(shopCustomers.organizationId, allowed.orgId),
          eq(shopCustomers.email, email),
        ),
      )
      .limit(1);

    /*
     * The same answer either way, and the same work either way.
     *
     * A wrong password and an address with no account must be indistinguishable
     * — including in how long they take, or the timing is the answer. So an
     * unknown address is still verified against a hash, and the result thrown
     * away.
     */
    const hash =
      customer?.passwordHash ??
      "$argon2id$v=19$m=65536,t=2,p=1$c2VudHJlbGxvZHVtbXlzYWx0$0000000000000000000000000000000000000000000";
    const right = await Bun.password.verify(password, hash).catch(() => false);

    if (!customer || !right) {
      return c.json(
        { error: "that email address and password do not match" },
        401,
        allowed.headers,
      );
    }

    await db
      .update(shopCustomers)
      .set({ lastSignInAt: new Date() })
      .where(eq(shopCustomers.id, customer.id));

    const token = await startSession(customer.id);
    c.header("set-cookie", cookieFor(token, allowed.secure));
    return c.json(
      {
        customer: {
          email: customer.email,
          name: customer.name,
          confirmed: customer.emailConfirmedAt !== null,
        },
      },
      200,
      allowed.headers,
    );
  });

  ctx.app.post("/api/shop/account/sign-out", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();

    const token = tokenFrom(c);
    if (token) {
      // The row goes, so the cookie is worthless even if it was copied.
      await db
        .delete(shopCustomerSessions)
        .where(eq(shopCustomerSessions.tokenHash, await hashToken(token)));
    }
    c.header("set-cookie", clearedCookie(allowed.secure));
    return c.json({ ok: true }, 200, allowed.headers);
  });

  /** Who this is, for a page deciding what to draw. */
  ctx.app.get("/api/shop/account", async (c: RouteContext) => {
    const allowed = await gateFor(c);
    if (!allowed) return c.notFound();
    const customer = await customerFrom(c, allowed.orgId);
    if (!customer) {
      return c.json(
        { customer: null, signUpOpen: signUpOpen() },
        200,
        allowed.headers,
      );
    }
    return c.json(
      {
        signUpOpen: signUpOpen(),
        customer: {
          email: customer.email,
          name: customer.name,
          confirmed: customer.confirmed,
          /*
           * "Everything else you have with us" — Booking, Subscriptions,
           * whatever else this contact touches beyond this shop. Null rather
           * than omitted when there is nothing to link to, so a storefront
           * built against this API never has to guess whether the field is
           * coming.
           */
          accountUrl: await accountUrlFor(
            customer.organizationId,
            customer.contactId,
          ),
        },
      },
      200,
      allowed.headers,
    );
  });
}

/** A new session, and the old expired ones tidied away with it. */
async function startSession(customerId: string): Promise<string> {
  const token = newToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 3600_000);
  await db.insert(shopCustomerSessions).values({
    customerId,
    tokenHash: await hashToken(token),
    expiresAt,
  });
  // Swept here rather than by a job: it is one statement, it happens exactly
  // when a row is added, and a table of dead sessions is a table somebody
  // eventually restores from a backup.
  await db
    .delete(shopCustomerSessions)
    .where(lt(shopCustomerSessions.expiresAt, new Date()));
  return token;
}

type PendingCustomer = typeof shopCustomers.$inferSelect;

/** The unconfirmed account a confirmation link names, while it still works. */
async function pendingFor(token: string): Promise<PendingCustomer | null> {
  if (token.length < 32) return null;
  const [row] = await db
    .select()
    .from(shopCustomers)
    .where(
      and(
        eq(shopCustomers.confirmTokenHash, await hashToken(token)),
        gt(shopCustomers.confirmExpiresAt, new Date()),
      ),
    )
    .limit(1);
  return row && row.emailConfirmedAt === null ? row : null;
}

async function confirmReply(
  c: RouteContext,
  found: PendingCustomer | null,
  state: "ask" | "wrong" | "done" | "gone",
  status: 200 | 401 | 404 = state === "gone" ? 404 : 200,
) {
  const shopName = found
    ? ((await settingsFor(found.organizationId)).name ??
      (await businessIdentity(found.organizationId)).name)
    : "Your account";
  return c.html(
    confirmAccountPage(shopName, {
      state,
      action: new URL(c.req.url).pathname,
      email: found?.email ?? null,
      credit: found ? await creditFor(found.organizationId, true) : null,
      logo: found ? await shopLogo(found.organizationId) : null,
    }),
    status,
    {
      // A page whose address is a credential: kept out of caches, and out of
      // the Referer of anything it links to.
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  );
}

/** What a refused sign-up says, for the storefront to show as it stands. */
export const SIGN_UP_CLOSED =
  "this shop can't send email yet, so accounts can't be made";

/**
 * Whether a confirmation email can be sent at all: mail set up, and an address
 * for the link to point at. Without both an account can never be confirmed.
 */
function signUpOpen(): boolean {
  return mailConfigured() && !!configuredBaseUrl();
}

/**
 * The confirmation email. `false` when there is no mail to send it with, so
 * the storefront can say so rather than promise an email that never comes.
 */
async function sendConfirmation(
  orgId: string,
  email: string,
  token: string,
): Promise<boolean> {
  const base = configuredBaseUrl();
  if (!mailConfigured() || !base) return false;
  const shop =
    (await settingsFor(orgId)).name ?? (await businessIdentity(orgId)).name;
  const link = `${base}/api/shop/account/confirm/${token}`;
  try {
    await emailAdapter().send({
      to: email,
      subject: `Confirm your account with ${shop}`,
      html: `<p>Somebody made an account with ${html(shop)} using this address. If it was you, open this link and enter the password you chose:</p>
<p><a href="${html(link)}">Confirm my account</a></p>
<p style="color:#666;font-size:12px">The link works for ${CONFIRM_HOURS} hours. If it was not you, ignore this message — the account stays empty and nothing else happens.</p>`,
    });
    return true;
  } catch (err) {
    console.error(
      `[shop] could not send an account confirmation: ${(err as Error).message}`,
    );
    return false;
  }
}
