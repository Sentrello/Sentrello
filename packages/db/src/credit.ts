/**
 * The "Powered by Sentrello" line at the foot of pages a visitor sees —
 * the sign-in screen, a form's thank-you page, anywhere a stranger lands.
 *
 * Lives in `db` rather than in a module for the same reason the portal
 * helpers do: the modules here render these pages, the ones in the sibling
 * repositories render more of them, and a module may only depend on the small
 * set of packages the container links in. One resolver means the sign-in page
 * and a shop's order confirmation cannot disagree about what is at the foot.
 *
 * Every instance shows it and nothing turns it off: for most people it is the
 * only place they will ever see the product named.
 */

export interface Credit {
  text: string;
  /** Where the line links, or plain text when null. */
  url: string | null;
}

/** The credit every instance shows. */
export const SENTRELLO_CREDIT: Credit = {
  text: "Powered by Sentrello",
  url: "https://sentrello.com",
};

/**
 * The credit one organization's public pages carry.
 *
 * Asynchronous and keyed by organization because that is how every page
 * already asks, though the answer is the same for all of them.
 *
 * @param _isPro deprecated and ignored; removed once Pro and Modules stop
 * passing it.
 */
export async function creditFor(
  _orgId: string,
  _isPro?: boolean,
): Promise<Credit> {
  return SENTRELLO_CREDIT;
}

/** The credit for a page with nobody signed in — the sign-in screen itself. */
export async function instanceCredit(): Promise<Credit> {
  return SENTRELLO_CREDIT;
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

/**
 * The line as markup, for server-rendered pages.
 *
 * Opens in a new tab: the visitor was in the middle of something — a
 * thank-you page is the receipt for it — and following the credit must not
 * take that away. The text is escaped here because it is typed by a business
 * and drawn on a page a stranger reads.
 */
export function creditFooter(credit: Credit | null): string {
  if (!credit || !credit.text.trim()) return "";
  const label = esc(credit.text.trim());
  const body = credit.url
    ? `<a href="${esc(credit.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    : label;
  return `<p class="credit">${body}</p>`;
}
