export {
  hasSubdivisions,
  SUBDIVISIONS,
  type Subdivision,
  subdivisionCode,
} from "@sentrello/module-sdk/subdivisions";

import { subdivisionCode } from "@sentrello/module-sdk/subdivisions";

/**
 * A country code and the subdivision beneath it, from whatever was typed.
 *
 * One definition of how a place is cleaned, because there are three ways one
 * reaches this module — a shopper's delivery address, the country a download's
 * buyer picks, and the business's own location — and the rate lookup is the
 * same for all three. Two of them were free text, and both charged nothing
 * when what was written was not what the rate was recorded under.
 */
/**
 * A refusal both the host and the module harness answer 400, naming the field.
 *
 * Not `asText` from the database package: this file is drawn in the browser
 * too, and the screens have no business importing a database.
 */
export class PlaceFieldError extends Error {
  readonly status = 400;
  constructor(field: string) {
    super(`${field} has to be text.`);
    this.name = "PlaceFieldError";
  }
}

/** `String()` without the two shapes it reads wrong: `{}` and `["NY"]`. */
function scalar(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  // Text, and nothing else: a number or a flag is not a place either.
  if (typeof value !== "string") throw new PlaceFieldError(field);
  return value;
}

export function normalisePlace(
  country: unknown,
  region: unknown,
): { country: string | null; region: string | null } {
  const code =
    scalar(country, "country").trim().toUpperCase().slice(0, 2) || null;
  const written = scalar(region, "region").trim().slice(0, 60) || null;
  return {
    country: code,
    region: written ? (subdivisionCode(code, written) ?? written) : null,
  };
}
