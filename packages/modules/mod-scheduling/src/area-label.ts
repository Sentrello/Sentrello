/**
 * What the travel-area setting is called, by the business's country.
 *
 * It read "Postcodes you travel to" everywhere, and the first market writes
 * ZIP codes. The example in the hint follows too: "802 covers 80202" means
 * nothing to a plumber in Leeds. An unset country gets the US wording, the
 * same default every other label in the product falls back to.
 *
 * Its own file, with nothing imported, so the settings screen and its test
 * can both read it.
 */
export function areaCodesLabel(country?: string | null): {
  label: string;
  example: string;
} {
  const code = (country ?? "").toUpperCase();
  if (code === "" || code === "US") {
    return { label: "ZIP codes", example: "802 covers 80202" };
  }
  if (code === "CA") {
    return { label: "Postal codes", example: "M5V covers M5V 3L9" };
  }
  if (code === "GB") {
    return { label: "Postcodes", example: "LS1 covers LS1 4AP" };
  }
  return { label: "Postcodes", example: "750 covers 75001" };
}
