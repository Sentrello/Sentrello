/**
 * The states and provinces this product sells into, and nothing else.
 *
 * A tax rate is looked up by country *and* subdivision, and the subdivision
 * arrived as free text: a customer who typed "New York" where the rate is
 * recorded as "NY" matched no row, fell through to a country-wide rate that
 * did not exist, and was charged nothing. The country beside it had been a
 * dropdown for exactly this reason since the first customer typed "UK".
 *
 * Two countries, because two are all that tax below the country: the US by
 * state and often by city, Canada by province with PST or Quebec's QST beside
 * GST. The UK charges one VAT and each EU member state charges its own, so a
 * subdivision there is an address line and never a rate. A country missing
 * from this list is a country whose subdivisions do not decide tax, and its
 * region field is left exactly as somebody wrote it.
 *
 * This is a closed list that moves when a country redraws its map, which is
 * why it can be kept here at all — unlike which of those states tax a
 * download, which changes every year and is the shop's own rate table.
 */

export interface Subdivision {
  code: string;
  name: string;
}

export const SUBDIVISIONS: Record<string, Subdivision[]> = {
  US: [
    { code: "AL", name: "Alabama" },
    { code: "AK", name: "Alaska" },
    { code: "AZ", name: "Arizona" },
    { code: "AR", name: "Arkansas" },
    { code: "CA", name: "California" },
    { code: "CO", name: "Colorado" },
    { code: "CT", name: "Connecticut" },
    { code: "DE", name: "Delaware" },
    { code: "DC", name: "District of Columbia" },
    { code: "FL", name: "Florida" },
    { code: "GA", name: "Georgia" },
    { code: "HI", name: "Hawaii" },
    { code: "ID", name: "Idaho" },
    { code: "IL", name: "Illinois" },
    { code: "IN", name: "Indiana" },
    { code: "IA", name: "Iowa" },
    { code: "KS", name: "Kansas" },
    { code: "KY", name: "Kentucky" },
    { code: "LA", name: "Louisiana" },
    { code: "ME", name: "Maine" },
    { code: "MD", name: "Maryland" },
    { code: "MA", name: "Massachusetts" },
    { code: "MI", name: "Michigan" },
    { code: "MN", name: "Minnesota" },
    { code: "MS", name: "Mississippi" },
    { code: "MO", name: "Missouri" },
    { code: "MT", name: "Montana" },
    { code: "NE", name: "Nebraska" },
    { code: "NV", name: "Nevada" },
    { code: "NH", name: "New Hampshire" },
    { code: "NJ", name: "New Jersey" },
    { code: "NM", name: "New Mexico" },
    { code: "NY", name: "New York" },
    { code: "NC", name: "North Carolina" },
    { code: "ND", name: "North Dakota" },
    { code: "OH", name: "Ohio" },
    { code: "OK", name: "Oklahoma" },
    { code: "OR", name: "Oregon" },
    { code: "PA", name: "Pennsylvania" },
    { code: "RI", name: "Rhode Island" },
    { code: "SC", name: "South Carolina" },
    { code: "SD", name: "South Dakota" },
    { code: "TN", name: "Tennessee" },
    { code: "TX", name: "Texas" },
    { code: "UT", name: "Utah" },
    { code: "VT", name: "Vermont" },
    { code: "VA", name: "Virginia" },
    { code: "WA", name: "Washington" },
    { code: "WV", name: "West Virginia" },
    { code: "WI", name: "Wisconsin" },
    { code: "WY", name: "Wyoming" },
    // Sales tax is charged in Puerto Rico and in three of the territories, so
    // a shop with customers there needs somewhere to put them.
    { code: "PR", name: "Puerto Rico" },
    { code: "GU", name: "Guam" },
    { code: "VI", name: "U.S. Virgin Islands" },
    { code: "AS", name: "American Samoa" },
    { code: "MP", name: "Northern Mariana Islands" },
  ],
  CA: [
    { code: "AB", name: "Alberta" },
    { code: "BC", name: "British Columbia" },
    { code: "MB", name: "Manitoba" },
    { code: "NB", name: "New Brunswick" },
    { code: "NL", name: "Newfoundland and Labrador" },
    { code: "NS", name: "Nova Scotia" },
    { code: "NT", name: "Northwest Territories" },
    { code: "NU", name: "Nunavut" },
    { code: "ON", name: "Ontario" },
    { code: "PE", name: "Prince Edward Island" },
    { code: "QC", name: "Quebec" },
    { code: "SK", name: "Saskatchewan" },
    { code: "YT", name: "Yukon" },
  ],
};

/** Whether a subdivision of this country can decide what tax is charged. */
export function hasSubdivisions(country: string | null | undefined): boolean {
  return SUBDIVISIONS[(country ?? "").toUpperCase()] !== undefined;
}

/**
 * The code a rate is recorded under, from whatever somebody wrote.
 *
 * The code itself, the name in any case, and the name with its punctuation and
 * spaces taken out — "Quebec", "quebec", "QUEBEC" and "PEI"'s long form all
 * reach the row a business typed. Null means it is not one of them, which is a
 * refusal upstream and never a rate of zero. Left as written for a country
 * whose subdivisions do not decide tax: an address line is not a lookup key.
 */
export function subdivisionCode(
  country: string | null | undefined,
  region: string | null | undefined,
): string | null {
  const list = SUBDIVISIONS[(country ?? "").toUpperCase()];
  const written = (region ?? "").trim();
  if (!list) return written || null;
  if (!written) return null;

  const flat = (value: string) => value.toUpperCase().replace(/[^A-Z]/g, "");
  const wanted = flat(written);
  const found = list.find((s) => s.code === wanted || flat(s.name) === wanted);
  return found?.code ?? null;
}
