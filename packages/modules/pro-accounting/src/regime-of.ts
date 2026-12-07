/**
 * The preset set a business's own country starts from.
 *
 * The first market when nothing is said, as everywhere else in the product.
 */
export function regimeOf(country: string | null | undefined): string {
  const code = (country ?? "").trim().toUpperCase();
  if (code === "US" || code === "") return "us";
  if (code === "CA") return "ca";
  if (code === "GB" || code === "UK") return "uk";
  // Every other country a business can be in is an EU member state.
  return "eu";
}
