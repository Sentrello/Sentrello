# Point of sale

`@sentrello/mod-pos`

Sells face to face on the same products, prices and books as the shop: tickets, shifts, tips, split bills, a kitchen pass, receipts and printers. It has an offline queue, so a dropped connection does not stop a sale. The guide for people using it: [pos.md](../../../docs/site/05-modules/pos.md).

## Where things are

- Routes: `/api/pos`, and `/pos/display`. Entry: `src/index.ts`; one file per concern (`cashup.ts`, `tickets.ts`, `split.ts`, `receipts.ts`).
- Permissions: `pos:read`, `sell`, `void`, `refund`, `supervise`, `manage`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_mod_pos`.
- Screens: `ui/src`, including the offline queue in `offline.ts`; build with `bun run build:ui`.
- Tests: 35 `src/*.test.ts` files and several in `ui/src`.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-pos/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The Shop (`requires: ["shop"]`), through `moduleService("shop")`, and its schema through `@sentrello/mod-shop`.
- Gives: Contact links for tickets. Nothing else consumes it.

## Working on it

Issues and pull requests about this module carry the GitHub label `point of sale`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
