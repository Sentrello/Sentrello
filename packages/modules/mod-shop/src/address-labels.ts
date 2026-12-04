/**
 * What an address form calls its three middle fields, by country.
 *
 * The form asked every shopper for a "Town or city", a "County or state" and a
 * "Postcode" — three British questions put to a market that is American first.
 * A US buyer looking for ZIP code found Postcode, and the field that decides
 * the tax was labelled with an English county.
 *
 * So the labels follow the country the same way `regionControl` already
 * follows it, and an unset or unrecognised country gets the US wording: that
 * is the first market, and on the storefront the country select sits *below*
 * these fields, so the labels are drawn before anybody has answered it.
 *
 * Four markets and no fifth. The list is the same scoping instrument as the
 * country dropdown — a country with no tax rules here has no business having
 * a label here either — and `address-labels.test.ts` fails if a market ever
 * gains a country this file has not been told about.
 */

export interface AddressLabels {
  /** The settlement line. */
  city: string;
  /** The line under the country, which in the US and Canada decides a rate. */
  region: string;
  /** The code the post office reads. */
  postal: string;
}

const US: AddressLabels = {
  city: "City",
  region: "State",
  postal: "ZIP code",
};
const CA: AddressLabels = {
  city: "City",
  region: "Province",
  postal: "Postal code",
};
const GB: AddressLabels = {
  city: "Town or city",
  region: "County",
  postal: "Postcode",
};
/** Every member state, where the region is an address line and never a rate. */
const EU: AddressLabels = {
  city: "City",
  region: "Region",
  postal: "Postal code",
};

export const ADDRESS_LABELS: Record<string, AddressLabels> = {
  US,
  CA,
  GB,
  IE: EU,
  AT: EU,
  BE: EU,
  BG: EU,
  HR: EU,
  CY: EU,
  CZ: EU,
  DK: EU,
  EE: EU,
  FI: EU,
  FR: EU,
  DE: EU,
  GR: EU,
  HU: EU,
  IT: EU,
  LV: EU,
  LT: EU,
  LU: EU,
  MT: EU,
  NL: EU,
  PL: EU,
  PT: EU,
  RO: EU,
  SK: EU,
  SI: EU,
  ES: EU,
  SE: EU,
};

/** The three labels for a country, falling back to the US wording. */
export function addressLabels(country?: string | null): AddressLabels {
  return ADDRESS_LABELS[(country ?? "").toUpperCase()] ?? US;
}
