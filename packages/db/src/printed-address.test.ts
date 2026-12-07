import { afterAll, expect, test } from "bun:test";
import { db } from "./client";
import { eq } from "./orm";
import { businessIdentity, printedAddress } from "./portal";
import * as schema from "./schema";

/**
 * The seller's whole address on every customer document.
 *
 * Found walking an instance as a British business: the invoice link, the
 * portal and the till receipt all printed "14 Kennel Lane" and stopped. The
 * town and the postcode were on the settings screen, stored on the
 * organization, and read by nothing that printed. Every one of those
 * documents reads `businessIdentity` (or `printedAddress` directly), so this
 * is where the whole address has to be.
 */

test("a British address prints the town, postcode and country", () => {
  expect(
    printedAddress({
      address: "14 Kennel Lane",
      city: "York",
      postcode: "YO1 7HH",
      countryCode: "GB",
    }),
  ).toBe("14 Kennel Lane\nYork\nYO1 7HH\nUnited Kingdom");
});

test("each market orders the town and postcode its own way", () => {
  expect(
    printedAddress({
      address: "Hauptstr. 1",
      city: "Berlin",
      postcode: "10115",
      countryCode: "DE",
    }),
  ).toBe("Hauptstr. 1\n10115 Berlin\nGermany");
  expect(
    printedAddress({
      address: "1 Main St",
      city: "Denver",
      postcode: "80202",
      countryCode: "US",
    }),
  ).toBe("1 Main St\nDenver 80202\nUnited States");
});

test("a part already typed into the street box is not printed twice", () => {
  expect(
    printedAddress({
      address: "14 Kennel Lane\nYork YO1 7HH",
      city: "York",
      postcode: "YO1 7HH",
      countryCode: "GB",
    }),
  ).toBe("14 Kennel Lane\nYork YO1 7HH\nUnited Kingdom");
  // A street named after the town is still a street.
  expect(
    printedAddress({ address: "14 York Road", city: "York", countryCode: "" }),
  ).toBe("14 York Road\nYork");
});

test("nothing at all is nothing, not an empty line", () => {
  expect(printedAddress({})).toBeNull();
  expect(printedAddress({ city: "Leeds" })).toBe("Leeds");
});

const orgId = `printed-address-${crypto.randomUUID().slice(0, 8)}`;

afterAll(async () => {
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("the identity every document reads carries the whole address", async () => {
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Barker Kennels",
    slug: orgId,
    address: "14 Kennel Lane",
    city: "York",
    postcode: "YO1 7HH",
    countryCode: "GB",
    createdAt: new Date(),
  });
  expect((await businessIdentity(orgId)).address).toBe(
    "14 Kennel Lane\nYork\nYO1 7HH\nUnited Kingdom",
  );
});

/**
 * The business's own province, between the town and the postcode.
 *
 * A Montreal business's invoice said "Montréal H2W 2R2" under its name and
 * "Montréal QC H3B 1A1" under its customer's: the customer's province was
 * read from the CRM and the business's own was never passed in.
 */
test("a North American address prints its state or province", () => {
  expect(
    printedAddress({
      address: "4100 rue Saint-Denis",
      city: "Montréal",
      region: "QC",
      postcode: "H2W 2R2",
      countryCode: "CA",
    }),
  ).toBe("4100 rue Saint-Denis\nMontréal QC H2W 2R2\nCanada");
  // Already typed into the street box: once. And "ON" inside "Toronto" is
  // not Ontario already said.
  expect(
    printedAddress({
      address: "1 King St W, Toronto",
      city: "Toronto",
      region: "ON",
      postcode: "M5H 1A1",
      countryCode: "CA",
    }),
  ).toBe("1 King St W, Toronto\nON M5H 1A1\nCanada");
  expect(
    printedAddress({
      address: "1 Main St\nDenver, CO 80202",
      city: "Denver",
      region: "CO",
      postcode: "80202",
      countryCode: "US",
    }),
  ).toBe("1 Main St\nDenver, CO 80202\nUnited States");
  // Elsewhere an address carries no region, and none is added.
  expect(
    printedAddress({
      address: "Hauptstr. 1",
      city: "Berlin",
      region: "BE",
      postcode: "10115",
      countryCode: "DE",
    }),
  ).toBe("Hauptstr. 1\n10115 Berlin\nGermany");
});
