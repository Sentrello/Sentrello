import { createHash } from "node:crypto";
import { rateLimit } from "@sentrello/module-sdk";
import { and, eq, isNull } from "drizzle-orm";
import { configuredBaseUrl } from "./base-url";
import { db } from "./client";
import * as schema from "./schema";

/**
 * Customer portal tokens.
 *
 * This lives in `db` rather than in the invoicing module because two things
 * need it — the module that renders the customer's page, and the module that
 * lets them pay from it — and a module may only depend on the small set of
 * packages the container links in. Importing another module's internals
 * resolves in development and fails inside the container, which takes the
 * whole module down with it.
 */

/** 32 random bytes, URL-safe: the link is the whole credential. */
export function newPortalToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Constant time: a token check that leaks timing is not a check. */
function tokenMatches(supplied: string, expected: string): boolean {
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

/**
 * How many portal-token lookups one caller may make in a minute.
 *
 * Sixty, which no real customer reaches: they follow a link from their own
 * email and read the page it opens. A script enumerating tokens reaches it in
 * a second.
 */
const LOOKUPS = 60;
const LOOKUP_WINDOW_MS = 60_000;

/**
 * The customer a portal token belongs to, or null.
 *
 * `caller` is who is asking — `callerKey(c)` from the module SDK — and it is
 * required because this function cannot know otherwise, and because the
 * counting below is half of what it does.
 *
 * **Looked up by the token's hash**, through a unique index. It used to load
 * every contact holding a token and compare each in constant time, so every
 * wrong guess from a stranger cost a scan of the whole customer list, through
 * the account page, the invoice portal, the subscriber portal or the autopay
 * pages. The row the hash finds is still compared with the token in constant
 * time, which keeps a row whose hash somehow disagrees from answering for a
 * token it does not hold.
 *
 * **Guessing is still limited**, because a cheap guess is still a guess.
 * Checked before the lookup, and every attempt counts, not only the wrong
 * ones: counting failures alone would need a peek that does not consume, and
 * the budget is set where honest use never arrives.
 */
export async function contactByPortalToken(token: string, caller: string) {
  if (token.length < 20) return null;
  if (!rateLimit(`portal-token:${caller}`, LOOKUPS, LOOKUP_WINDOW_MS).allowed) {
    return null;
  }

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.portalTokenHash, portalTokenHash(token)))
    .limit(1);
  return row && tokenMatches(token, row.portalToken ?? "") ? row : null;
}

/**
 * The columns that are a customer's portal login, and so never leave the
 * server.
 *
 * Whoever holds the token reads that customer's invoices at `/account/:token`
 * with no session; its hash is what the lookup above finds a row by. Named
 * here, beside the lookup, because every place a contact is handed out — the
 * CRM's routes, the change feed, a webhook body — has to agree on the list,
 * and the copies they used to keep each named the same two fields by hand.
 */
export const CREDENTIAL_FIELDS = ["portalToken", "portalTokenHash"] as const;

/** A row as it may be read: everything but the portal login. */
export function withoutCredentials<T extends Record<string, unknown>>(
  row: T,
): Omit<T, (typeof CREDENTIAL_FIELDS)[number]> {
  type Readable = Omit<T, (typeof CREDENTIAL_FIELDS)[number]>;
  if (!CREDENTIAL_FIELDS.some((field) => field in row)) return row as Readable;
  const copy: Record<string, unknown> = { ...row };
  for (const field of CREDENTIAL_FIELDS) delete copy[field];
  return copy as Readable;
}

/** What `contacts.portal_token_hash` holds for a token: SHA-256, hex. */
export function portalTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The customer's token, minted on first need. `rotate` revokes the old one. */
export async function ensurePortalToken(
  contact: { id: string; portalToken: string | null },
  rotate = false,
): Promise<string> {
  if (contact.portalToken && !rotate) return contact.portalToken;
  const token = newPortalToken();
  if (rotate) {
    await db
      .update(schema.contacts)
      .set({ portalToken: token })
      .where(eq(schema.contacts.id, contact.id));
    return token;
  }
  /*
   * Minted only where there is none, and otherwise the one already there.
   *
   * `contact` is whatever the caller read, and two callers that read it at
   * once both found no token. Both wrote, the second over the first, so one
   * customer got two emails at the same moment and the link in the first had
   * already stopped working.
   */
  const [minted] = await db
    .update(schema.contacts)
    .set({ portalToken: token })
    .where(
      and(
        eq(schema.contacts.id, contact.id),
        isNull(schema.contacts.portalToken),
      ),
    )
    .returning({ portalToken: schema.contacts.portalToken });
  if (minted) return token;
  const [held] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id))
    .limit(1);
  return held?.portalToken ?? token;
}

/**
 * The seller's whole address, as one block a document prints line by line.
 *
 * The settings screen asks for the street in one box and the city, postcode
 * and country in their own fields, and every customer document printed only
 * the first box: "14 Kennel Lane", with no town, no postcode and no country,
 * on the invoices, the portal and the till receipt of a business whose VAT
 * receipts must carry its address. The parts are added here, once, so no
 * document can print half of it again.
 *
 * A part already typed into the street box is not printed twice: businesses
 * filled in the whole address there before the parts existed.
 */
export function printedAddress(org: {
  address?: string | null;
  city?: string | null;
  /** The state or province: printed where the country's addresses carry one. */
  region?: string | null;
  postcode?: string | null;
  countryCode?: string | null;
}): string | null {
  const street = (org.address ?? "").trim();
  // Only what follows the first line, or the first comma, can already hold
  // the town: "14 York Road" names a street, not the city of York.
  const streetLines = street.split("\n");
  const rest = (
    streetLines.length > 1
      ? streetLines.slice(1).join(" ")
      : street.split(",").slice(1).join(" ")
  )
    .toLowerCase()
    .replace(/\s+/g, " ");
  const missing = (part?: string | null) => {
    const value = (part ?? "").trim();
    return value && !rest.includes(value.toLowerCase().replace(/\s+/g, " "))
      ? value
      : "";
  };
  const city = missing(org.city);
  const postcode = missing(org.postcode);
  // A whole word, where the other parts are matched anywhere: "ON" is inside
  // "Toronto", and Ontario would never be printed.
  const said = (org.region ?? "").trim();
  const region =
    said &&
    !` ${rest.replace(/[,.]/g, " ")} `.includes(` ${said.toLowerCase()} `)
      ? said
      : "";
  const code = (org.countryCode ?? "").trim().toUpperCase();
  let country = "";
  if (/^[A-Z]{2}$/.test(code)) {
    try {
      country = missing(
        new Intl.DisplayNames("en", { type: "region" }).of(
          code === "EL" ? "GR" : code,
        ),
      );
    } catch {
      country = "";
    }
  }
  // Each country orders the town and the postcode its own way: the UK and
  // Ireland give the postcode a line of its own, North America writes it
  // after the town, and most of Europe writes it in front. North America
  // also puts the state or province between the two, and a business's own
  // address went out without it: "Montréal H2W 2R2", beside a customer's
  // that said QC.
  const town =
    code === "GB" || code === "IE"
      ? [city, postcode]
      : code === "US" || code === "CA"
        ? [[city, region, postcode].filter(Boolean).join(" ")]
        : [[postcode, city].filter(Boolean).join(" ")];
  const lines = [street, ...town, country].filter(Boolean);
  return lines.length ? lines.join("\n") : null;
}

/**
 * Who an invoice is made out to: the person, their company and its address.
 *
 * A Montreal invoice read "For François Côté" and nothing else, though his
 * company and its address were on the record. A business customer files an
 * invoice by the company's name, and in Canada and Europe a buyer reclaiming
 * the tax needs the invoice to name it. The address is the company's, since
 * that is where the CRM keeps one; a person with no company has none.
 */
export async function buyerFor(
  organizationId: string,
  contactId: string | null,
): Promise<{
  name: string;
  company: string | null;
  address: string | null;
} | null> {
  if (!contactId) return null;
  const [row] = await db
    .select({
      name: schema.contacts.name,
      company: schema.companies.name,
      address: schema.companies.address,
      city: schema.companies.city,
      state: schema.companies.state,
      postcode: schema.companies.postcode,
      country: schema.companies.country,
    })
    .from(schema.contacts)
    // Both sides filtered to the document's own organisation: a foreign id
    // left on a row must not put a stranger's name on a shared page.
    .leftJoin(
      schema.companies,
      and(
        eq(schema.companies.id, schema.contacts.companyId),
        eq(schema.companies.organizationId, organizationId),
      ),
    )
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    name: row.name,
    company: row.company?.trim() || null,
    address: row.company
      ? printedAddress({
          address: row.address,
          city: row.city,
          region: row.state,
          postcode: row.postcode,
          countryCode: row.country,
        })
      : null,
  };
}

/**
 * The seller's own details, for a document a customer keeps.
 *
 * Lives beside the portal helpers rather than in a module because four places
 * send customer-facing mail — the invoicing module, the overdue job, and the
 * receipts — and a module may only import the small set of packages the
 * container links in. One reader means an invoice email and the portal page
 * cannot disagree about who the business is.
 */
export async function businessIdentity(orgId: string) {
  const [org] = await db
    .select()
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);

  return {
    name: org?.name ?? "",
    address: org ? printedAddress(org) : undefined,
    taxId: org?.taxId,
    taxIdLabel: org?.taxIdLabel,
    qstNumber: org?.qstNumber,
    paymentInstructions: org?.paymentInstructions,
    /*
     * How this business writes a number, which is not how every business
     * does. `€1,279.97` is the American way of writing a European figure:
     * Germany reads `1.279,97 €` and France `1 279,97 €`, and a Canadian
     * invoicing in dollars was shown `CA$1,279.97` — the form you use when
     * you are *not* in Canada.
     *
     * The country is enough on its own, and `moneyLocale` turns it into the
     * locale that market's own invoices are written in. It is asked for on
     * the business settings screen, under the postcode, and is the second
     * thing the onboarding checklist sends somebody to fill in.
     */
    countryCode: org?.countryCode,
  };
}

/**
 * The locale a business's own figures are written in.
 *
 * The seller's convention, not the reader's: this is the seller's document,
 * and a German business's invoice is written the German way wherever it is
 * opened. Re-exported here because every caller in the platform and its
 * modules already reaches for `@sentrello/db/portal` beside
 * `businessIdentity`, and the country it reads comes off the same row.
 */
export { moneyLocale } from "@sentrello/module-sdk/money-locale";

/**
 * Where a customer sees everything they have with one business.
 *
 * The page is `account/:token`, and the token is the contact's own — minted
 * for an invoice, a subscription or a booking, whichever came first. Null
 * when this contact has never been given one, or when the instance does not
 * know its own address: a link to nowhere is worse on a customer's page than
 * no link, because they will click it.
 *
 * Here rather than in a module because four modules wanted it and three of
 * them wrote it — the same twenty lines, three times, in three repositories.
 * A copy is a thing that drifts; this one had already started to, with one
 * copy minting a token and the others refusing to.
 */
export async function accountUrlFor(
  organizationId: string,
  contactId: string | null,
): Promise<string | null> {
  if (!contactId) return null;
  const base = configuredBaseUrl();
  if (!base) return null;

  const [contact] = await db
    .select({ portalToken: schema.contacts.portalToken })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, contactId),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);

  return contact?.portalToken ? `${base}/account/${contact.portalToken}` : null;
}

/**
 * What somebody sees when a customer link does not work.
 *
 * It used to be Hono's bare `404 Not Found`: no title, no sentence, no link,
 * on a page a customer reached by following a bill their supplier sent them.
 * A dead link is an ordinary thing — an email wraps a long URL and breaks it,
 * a token is replaced, a bookmark goes stale — and the person meeting it has
 * no idea whether they still owe money, whether the business exists, or what
 * to do next. A blank browser error is a bad answer to all three.
 *
 * Deliberately the same page for every bad token, and it names no business.
 * Which token was once real is not a customer's question and is not anybody
 * else's either: a different page for a token that used to work would tell a
 * stranger guessing at links when they had guessed close.
 *
 * Here rather than in the invoicing module for the reason at the top of this
 * file: the bill and the account page are drawn by two different modules and
 * both need it, and a module may only depend on this package.
 */
export function deadLinkPage(): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>This link does not work</title>
<style>
  :root { color-scheme: light dark }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    padding:1.5rem; font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;
    background:#faf9f7; color:#1a1a1a }
  main { max-width:32rem }
  h1 { margin:0 0 .5rem; font-size:1.375rem }
  p { margin:0; color:#555 }
  @media (prefers-color-scheme: dark) {
    body { background:#17181a; color:#ececec }
    p { color:#b4b4b4 }
  }
</style>
</head><body><main>
<h1>This link does not work</h1>
<p>It may have been replaced, or part of it lost on the way — an email will
break a long link when it wraps one. Ask whoever sent it for a new one.
Nothing has gone: the page is still there for the right link.</p>
</main></body></html>`;
}
