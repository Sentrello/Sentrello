import { expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { momentAt, partsIn } from "@sentrello/db/timezone";
import { shopProducts } from "./schema";
import { shopOrders } from "./schema-sales";
import { shopDashboard, shopFigures } from "./summary";

/**
 * The summary answers at all.
 *
 * It is a panel on the platform dashboard and the module's own front page, and
 * it was one of three that answered "Something went wrong" — a `Date` handed
 * straight into a raw `sql` template, which the driver refuses before Postgres
 * ever sees it. An empty shop is enough to catch that: the query still runs.
 */
test("a shop with nothing in it still answers", async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  const suffix = crypto.randomUUID().slice(0, 8);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      id: crypto.randomUUID(),
      name: `Shop summary ${suffix}`,
      slug: `shop-summary-${suffix}`,
      createdAt: new Date(),
    })
    .returning();
  if (!org) throw new Error("could not create organization");

  try {
    const figures = await shopFigures(org.id);
    expect(figures.length).toBeGreaterThan(0);
    expect(figures.every((f) => f.value === 0)).toBe(true);
    await shopDashboard(org.id);
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
  }
});

/**
 * "This month" is the business's month, not UTC's.
 *
 * Kiritimati is fourteen hours ahead, so its month begins the afternoon before
 * UTC's does. A sale a minute after its month began is this month's there; a
 * sale a minute before is last month's — and a UTC month got both wrong for
 * every hour the two calendars disagreed. The chart's last bar has to agree.
 */
test("this month is counted where the business is", async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  const zone = "Pacific/Kiritimati";
  const suffix = crypto.randomUUID().slice(0, 8);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      id: crypto.randomUUID(),
      name: `Shop month ${suffix}`,
      slug: `shop-month-${suffix}`,
      timezone: zone,
      createdAt: new Date(),
    })
    .returning();
  if (!org) throw new Error("could not create organization");

  const here = partsIn(new Date(), zone);
  const began = momentAt(
    { year: here.year, month: here.month, day: 1, hours: 0, minutes: 0 },
    zone,
  );
  const sale = (number: string, cents: number, placedAt: Date) => ({
    organizationId: org.id,
    number: `M-${suffix}-${number}`,
    token: crypto.randomUUID().replace(/-/g, ""),
    status: "paid",
    email: "buyer@example.test",
    currency: "USD",
    subtotalCents: cents,
    totalCents: cents,
    paidCents: cents,
    testMode: false,
    placedAt,
  });

  try {
    await db
      .insert(shopOrders)
      .values([
        sale("in", 1_000, new Date(began.getTime() + 60_000)),
        sale("before", 7_000, new Date(began.getTime() - 60_000)),
      ]);
    const figures = await shopFigures(org.id);
    expect(figures.find((f) => f.label === "Sold this month")?.value).toBe(
      1_000,
    );
    const { months } = await shopDashboard(org.id);
    const thisMonth = `${here.year}-${String(here.month).padStart(2, "0")}`;
    expect(months.find((m) => m.month === thisMonth)?.soldCents).toBe(1_000);
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
  }
});

/**
 * A shop on sale with no processor connected tells its owner.
 *
 * Shoppers learned it at Pay, and the owner did not learn it at all. The flag
 * goes off once an account is connected, and stays off for a shop with
 * nothing on sale.
 */
test("the dashboard says when a shop on sale cannot take payments", async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  const suffix = crypto.randomUUID().slice(0, 8);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      id: crypto.randomUUID(),
      name: `Shop payments ${suffix}`,
      slug: `shop-payments-${suffix}`,
      createdAt: new Date(),
    })
    .returning();
  if (!org) throw new Error("could not create organization");

  try {
    expect((await shopDashboard(org.id)).cannotTakePayments).toBe(false);

    await db.insert(shopProducts).values({
      organizationId: org.id,
      name: "On sale",
      slug: `on-sale-${suffix}`,
      status: "published",
    });
    expect((await shopDashboard(org.id)).cannotTakePayments).toBe(true);

    await db.insert(schema.paymentAccounts).values({
      organizationId: org.id,
      provider: "stripe",
      mode: "test",
      enabled: true,
      publicKey: "pk_test_stub",
    });
    expect((await shopDashboard(org.id)).cannotTakePayments).toBe(false);
  } finally {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
  }
});
