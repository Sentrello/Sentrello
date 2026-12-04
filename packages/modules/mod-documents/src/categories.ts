/**
 * What kind of thing a document is, and what a reader is shown for it.
 *
 * Two separate things, on purpose. `CATEGORIES` are the values stored in the
 * `category` column and posted by the upload form — data, in the database
 * already, so `licence` stays spelled that way for ever. `CATEGORY_LABELS` is
 * what a screen prints, and the product is American: "License". The dropdown
 * used to render the stored value straight into the option's text, which put
 * the one British word in the module on a screen next to "Color" and
 * "Organization".
 *
 * Both halves live here rather than in each screen because the server and the
 * UI bundle each had their own copy of the list, and a third copy for the
 * labels is how the two drift apart.
 */
export const CATEGORIES = [
  "insurance",
  "certificate",
  "licence",
  "contract",
  "other",
] as const;

export type Category = (typeof CATEGORIES)[number];

export const isCategory = (v: unknown): v is Category =>
  CATEGORIES.includes(v as Category);

/** Display only. Never write one of these to the database. */
export const CATEGORY_LABELS: Record<Category, string> = {
  insurance: "Insurance",
  certificate: "Certificate",
  licence: "License",
  contract: "Contract",
  other: "Other",
};

/**
 * The label for a category that arrived as a plain string.
 *
 * A row read back from the API is typed `string`, and a category this build
 * has never heard of is shown as it came rather than as nothing at all.
 */
export function categoryLabel(value: string): string {
  return isCategory(value) ? CATEGORY_LABELS[value] : value;
}
