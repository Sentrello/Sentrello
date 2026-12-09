/**
 * How a business writes a number, from the country on its settings screen.
 *
 * ## Why this is a table and not `en-${country}`
 *
 * It was `en-${country}` — `en-DE`, `en-CA`, `en-FR` — and on a Mac that
 * works: macOS carries a recent CLDR, which gives `en-DE` Germany's
 * separators. **On Linux it does not.** The same call in the container this
 * product ships in returns `€1,279.97` for `en-DE`, because number symbols
 * are inherited from the *language* and only newer data adds the European
 * `en-150` branch underneath it.
 *
 * Nothing throws and nothing warns. `Intl.NumberFormat.supportedLocalesOf`
 * even answers that `en-DE` is supported, and then formats it as `en`. So the
 * whole of the money work landed, passed on the machine it was written on,
 * and would have been a no-op on every instance anybody actually runs — found
 * because the tests assert the *string a customer reads* rather than the tag,
 * and CI runs on Linux.
 *
 * Each market maps to a real locale instead, which every ICU build has had
 * for twenty years. The language is the one the country's own invoices are
 * written in; only the number matters here, so nothing else in the product
 * changes language with it.
 *
 * The four markets are the whole list on purpose — the US, Canada, the UK and
 * the EU is where this product sells, and a country missing from here falls
 * back to `en-US` rather than guessing.
 */
const LOCALES: Record<string, string> = {
  US: "en-US",
  CA: "en-CA",
  GB: "en-GB",
  IE: "en-IE",
  // The EU, as `distance-selling.ts` counts it. Belgium and Luxembourg each
  // have more than one official language and identical number conventions in
  // both, so either tag gives the same figure.
  AT: "de-AT",
  BE: "nl-BE",
  BG: "bg-BG",
  HR: "hr-HR",
  CY: "el-CY",
  CZ: "cs-CZ",
  DK: "da-DK",
  EE: "et-EE",
  FI: "fi-FI",
  FR: "fr-FR",
  DE: "de-DE",
  GR: "el-GR",
  // Greece as the VAT register spells it, for a record typed that way.
  EL: "el-GR",
  HU: "hu-HU",
  IT: "it-IT",
  LV: "lv-LV",
  LT: "lt-LT",
  LU: "fr-LU",
  MT: "mt-MT",
  NL: "nl-NL",
  PL: "pl-PL",
  PT: "pt-PT",
  RO: "ro-RO",
  SK: "sk-SK",
  SI: "sl-SI",
  ES: "es-ES",
  SE: "sv-SE",
};

/**
 * The locale a business's own documents are written in, from its country.
 *
 * `en-US` when the country is missing, malformed, or somewhere this product
 * does not sell into — which is the behaviour every instance had before any
 * of this, so a business that has never filled the field in sees no change.
 */
export function moneyLocale(countryCode?: string | null): string {
  const region = (countryCode ?? "").trim().toUpperCase();
  return LOCALES[region] ?? "en-US";
}

/** The markets with a convention of their own, for the tests that walk them. */
/**
 * How a business types a number, which is its country's way except in Quebec.
 *
 * A Canadian business got `en-CA` whatever its province, so on Quebec books
 * "1 234,56" was refused, "1,500" was fifteen hundred, and the QST typed the
 * way it is written, "9,975", was a rate of nine thousand per cent. The
 * province is the only subdivision in our markets whose convention differs
 * from its country's: a space for thousands and a comma for the decimal.
 *
 * For what is typed into a box and put back into one. What a screen or a
 * document prints stays with `moneyLocale`.
 */
export function typingLocale(
  countryCode?: string | null,
  region?: string | null,
): string {
  const country = (countryCode ?? "").trim().toUpperCase();
  const province = (region ?? "").trim().toUpperCase().replace(/^CA-/, "");
  if (country === "CA" && province === "QC") return "fr-CA";
  return moneyLocale(countryCode);
}

export const MONEY_MARKETS = Object.keys(LOCALES);

/**
 * How a business writes a date on its own documents, from its number locale.
 *
 * Always English, because the pages are: `de-DE` would turn "Dec" into
 * "Dez." on an otherwise English invoice. Only the order follows the
 * business. The portal wrote "Jan 6, 2027" for a business in York, because
 * it fell back to the American order, while the invoice it linked to wrote
 * "7 Dec 2026" for everybody, a business in Denver included. The US and
 * Canada write the month first; the UK and the EU the day.
 */
export function dateLocale(locale?: string | null): string {
  if (!locale || locale === "en-US") return "en-US";
  if (locale === "en-CA") return "en-CA";
  return "en-GB";
}

/**
 * What a business's tax number is called where it trades, for a label the
 * business has not typed itself. A Montreal business was offered "VAT
 * number", which is the one name its number is never given.
 */
export function taxNumberLabel(countryCode?: string | null): string {
  const region = (countryCode ?? "").trim().toUpperCase();
  if (region === "CA") return "GST/HST";
  if (region === "US") return "EIN";
  if (region in LOCALES) return "VAT number";
  return "Tax number";
}

/**
 * Every registration number a customer document prints, label first.
 *
 * Quebec asks for two: the GST/HST number and the QST number, each named, on
 * every invoice and receipt. One list so the invoice, the portal, the
 * statement, the email and the till cannot print a different pair.
 */
export function registrationNumbers(b: {
  taxId?: string | null;
  taxIdLabel?: string | null;
  qstNumber?: string | null;
  countryCode?: string | null;
}): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  const taxId = b.taxId?.trim();
  if (taxId) {
    out.push({
      label: b.taxIdLabel?.trim() || taxNumberLabel(b.countryCode),
      value: taxId,
    });
  }
  const qst = b.qstNumber?.trim();
  if (qst) out.push({ label: "QST", value: qst });
  return out;
}
