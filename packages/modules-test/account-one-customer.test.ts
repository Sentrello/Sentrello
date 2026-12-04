import { beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import { upsertContact } from "../modules/mod-scheduling/src/account-section";
import scheduling from "../modules/mod-scheduling/src/index";
import { bookings } from "../modules/mod-scheduling/src/schema";
import shop from "../modules/mod-shop/src/index";
import { linkContact } from "../modules/mod-shop/src/orders";
import { shopOrders } from "../modules/mod-shop/src/schema-sales";
import subscriptions from "../modules/mod-subscriptions/src/index";

/**
 * The reason this feature exists, said as one scenario rather than three
 * separate ones: a customer who buys from the shop often, has a
 * dog-wash subscription and is mid-course on dog training is one person, not
 * three. Each module resolves the same email to the same CRM contact — Shop's
 * `linkContact`, Booking's `upsertContact`, and whoever raises a subscription
 * for an existing customer — and none of the three may mint a second one for
 * somebody the others already know.
 */

registerForTest(shop);
registerForTest(scheduling);
registerForTest(subscriptions);

beforeAll(async () => {
  for (const [dir, table] of [
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["mod-subscriptions", "__drizzle_migrations_subscriptions"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${dir}/drizzle`,
      table,
    );
  }
});

test("a shopper, a booker and a subscriber with one email are one contact, visible in all three sections", async () => {
  const org = await makeOrganization(crypto.randomUUID());
  const email = `one-customer-${crypto.randomUUID().slice(0, 8)}@example.test`;

  // Shop sees them first, buying something.
  const [order] = await db
    .insert(shopOrders)
    .values({
      organizationId: org,
      number: `S-${crypto.randomUUID().slice(0, 8)}`,
      token: crypto.randomUUID(),
      currency: "USD",
      subtotalCents: 4500,
      totalCents: 4500,
      status: "paid",
      email,
      customerName: "Odette Vandermeer",
    })
    .returning();
  if (!order) throw new Error("order insert returned no row");
  const shopContactId = await linkContact(order);
  if (!shopContactId) throw new Error("the shop order did not link a contact");
  // `linkContact` only resolves the contact; writing it onto the order is the
  // caller's job, exactly as `applyPaymentEvent` does it in `orders.ts`.
  await db
    .update(shopOrders)
    .set({ contactId: shopContactId })
    .where(eq(shopOrders.id, order.id));

  // Then they book a dog-training session.
  const { id: bookingContactId } = await upsertContact(
    org,
    "Odette Vandermeer",
    email,
    "555-0100",
  );

  // And somebody signs them up for the wash club — whoever raises a
  // subscription for a known customer looks the contact up rather than
  // inventing one, the same as the two calls above did.
  const [existingContact] = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    )
    .limit(1);
  if (!existingContact) throw new Error("no contact to subscribe");
  await db.insert(schema.recurringProfiles).values({
    organizationId: org,
    contactId: existingContact.id,
    kind: "subscription",
    interval: "weekly",
    intervalCount: 1,
    nextRunAt: new Date(),
    unitPriceCents: 3_500,
  });

  // One person throughout, in the one place CRM keeps people.
  expect(bookingContactId).toBe(shopContactId);
  expect(existingContact.id).toBe(shopContactId);
  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.portalToken).toBeTruthy();

  // `upsertContact` alone resolves the contact for a booking, the same way
  // `linkContact` alone resolved it for the order above — the appointment
  // itself is a separate row, made here the way the live booking flow makes
  // one.
  await db.insert(bookings).values({
    organizationId: org,
    serviceId: crypto.randomUUID(),
    contactId: bookingContactId,
    startsAt: new Date(Date.now() + 24 * 3600_000),
    endsAt: new Date(Date.now() + 25 * 3600_000),
    customerName: "Odette Vandermeer",
    customerEmail: email,
    status: "confirmed",
  });

  // And all three modules' sections find that one contact.
  const shopSection = allAccountSections().find((s) => s.id === "shop-orders");
  const bookingSection = allAccountSections().find((s) => s.id === "booking");
  const subsSection = allAccountSections().find(
    (s) => s.id === "subscriptions",
  );
  if (!shopSection || !bookingSection || !subsSection) {
    throw new Error("not every module's account section registered");
  }

  expect(await shopSection.hasAny(org, shopContactId)).toBe(true);
  expect(await bookingSection.hasAny(org, shopContactId)).toBe(true);
  expect(await subsSection.hasAny(org, shopContactId)).toBe(true);

  // Four deletes became one: the organization owns every row above.
  await dropOrganization(org);
});
