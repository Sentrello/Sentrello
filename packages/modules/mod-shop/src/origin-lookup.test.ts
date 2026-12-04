import { expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import type { RouteContext } from "@sentrello/module-sdk";
import { publicShop } from "./public-shop";
import { shopSettings } from "./schema";

/**
 * The shop a storefront belongs to is found by the same rule that lets it in.
 *
 * Two shops on one instance, so "the only shop here" cannot paper over a miss.
 * The first lists `*.<domain>`, which the platform's rule reads as the site and
 * every subdomain of it. The lookup used to read it as one level down only, and
 * answered nobody for the site itself and for a deeper subdomain.
 */
test("a listed wildcard finds its shop at any depth, and the site itself", async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  const suffix = crypto.randomUUID().slice(0, 8);
  const domain = `lookup-${suffix}.example.test`;
  const orgs = [crypto.randomUUID(), crypto.randomUUID()];
  await db.insert(schema.organizations).values(
    orgs.map((id, i) => ({
      id,
      name: `Lookup ${suffix} ${i}`,
      slug: `lookup-${suffix}-${i}`,
      createdAt: new Date(),
    })),
  );
  await db.insert(shopSettings).values([
    { organizationId: orgs[0] as string, allowedOrigins: [`*.${domain}`] },
    { organizationId: orgs[1] as string, allowedOrigins: [`other-${domain}`] },
  ]);

  const asked = (origin: string) =>
    ({
      req: {
        method: "GET",
        url: "http://localhost/api/public/shop/products",
        header: (name: string) =>
          name.toLowerCase() === "origin" ? origin : undefined,
      },
    }) as unknown as RouteContext;

  try {
    for (const site of [
      `https://shop.${domain}`,
      `https://${domain}`,
      `https://eu.shop.${domain}`,
    ]) {
      expect((await publicShop(asked(site)))?.orgId).toBe(orgs[0]);
    }
    expect(await publicShop(asked(`https://elsewhere-${domain}`))).toBeNull();
  } finally {
    for (const id of orgs) {
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, id));
    }
  }
});
