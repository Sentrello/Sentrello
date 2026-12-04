/**
 * Where a business will actually travel to.
 *
 * A mobile trade works within an area and turns down the rest, and a booking
 * system that takes a job ninety miles away has cost somebody a morning. This
 * asks for the customer's postcode when the appointment is at their address,
 * and refuses the ones outside the area with a straight answer.
 *
 * Postcodes rather than a radius on a map: a radius needs the customer's
 * address turned into a point, which needs a geocoding service, an account and
 * a key — none of which a self-hosted instance should have to have. Postcode
 * prefixes are what trades already use to describe their patch ("we do 802 and
 * 803"), they are exact, and they work the same in the US, Canada, the UK and
 * the EU.
 *
 * Known limit: prefix matching only. A radius in miles is the upgrade, and it
 * wants a geocoder configured in the module's settings the way any other
 * third-party integration is.
 */

/**
 * A postcode as something two of them can be compared by.
 *
 * "SW1A 1AA", "sw1a1aa" and "SW1A-1AA" are one postcode written three ways,
 * and a customer will use whichever they are used to.
 */
export function normalizePostcode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Whether an address is somewhere the business goes.
 *
 * An empty area is everywhere — that is what every instance starts as, and a
 * business that never opens the screen must not find bookings being refused.
 * Otherwise it is a prefix match, so "802" covers every Denver postcode and
 * "SW1A 1AA" covers exactly one address.
 */
export function withinServiceArea(area: string[], postcode: string): boolean {
  const codes = area.map(normalizePostcode).filter(Boolean);
  if (codes.length === 0) return true;
  const given = normalizePostcode(postcode);
  if (!given) return false;
  return codes.some((code) => given.startsWith(code));
}

/** What the business said its area is, in the words it typed. */
export function describeServiceArea(area: string[]): string {
  const codes = area.map((code) => code.trim()).filter(Boolean);
  if (codes.length === 0) return "";
  if (codes.length <= 6) return codes.join(", ");
  return `${codes.slice(0, 6).join(", ")} and ${codes.length - 6} more`;
}
