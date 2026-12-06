# Subscriptions

`@sentrello/mod-subscriptions`

Sell the same thing every month, and let a customer manage their own: plans, proration, usage billing, autopay and dunning when a payment fails. The guide for people using it: [subscriptions.md](../../../docs/site/05-modules/subscriptions.md).

## Where things are

- Routes: `/api/subscriptions`, and the customer portal under `/portal/:token`. Entry: `src/index.ts`; billing in `src/billing.ts`, dunning in `src/dunning.ts`, usage in `src/usage*.ts`.
- Jobs: `subscriptions-billing`, `subscriptions-usage-settlement`, `subscriptions-autopay`, `subscriptions-dunning`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_subscriptions`. Some subscription tables live in the platform schema (`@sentrello/db/subscriptions`).
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 24 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-subscriptions/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Invoices and the ledger from the platform tables, `@sentrello/email`. No `requires` is declared.
- Gives: `SUBSCRIPTIONS_SERVICE`, which the shop reads, plus contact links and an account-page section.

## Working on it

Issues and pull requests about this module carry the GitHub label `subscriptions`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
