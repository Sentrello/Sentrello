# Shop

`@sentrello/mod-shop`

Sells online, with orders and money landing in the same system as everything else: catalogue, inventory, discounts, checkout, customer accounts, and an embeddable storefront for a site built with anything. The guide for people using it: [shop.md](../../../docs/site/05-modules/shop.md), [shop-frontend.md](../../../docs/site/05-modules/shop-frontend.md).

## Where things are

- Routes: `/api/shop`; public `/shop`, `/shop/cart`, `/shop/orders`, `/shop/embed.js`, `/shop/sitemap.xml`. Entry: `src/index.ts`; checkout in `src/checkout.ts`, orders in `src/orders.ts`.
- Jobs: `sweep-baskets`, `backfill-account-links`, `expire-unpaid-orders`, `catch-up-fees`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_mod_shop`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 46 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-shop/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The CRM and Money (`requires: ["crm", "money"]`); Subscriptions' service, when loaded.
- Gives: The `shop` service (`ShopApi`) the till uses, contact links, search, a crawlable sitemap and an account-page section.

## Working on it

Issues and pull requests about this module carry the GitHub label `shop`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
