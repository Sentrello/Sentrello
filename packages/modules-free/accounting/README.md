# Accounting

`@sentrello/module-accounting`

Double-entry books that agree with your invoicing, because both read the same records. A chart of accounts, a journal, transactions and expenses, reports, and VAT and Canadian sales-tax returns. The guide for people using it: [accounting.md](../../../docs/site/02-core/accounting.md).

## Where things are

- Routes: `/api/accounting`, `/api/accounts`, `/api/transactions`, `/api/expenses`, `/api/journal`, `/api/reports`, in `src/index.ts` and the files beside it (`mtd-routes.ts`, `reports.ts`, `vat-return.ts`).
- Permissions: `bookkeeping:*` and `reports:read`.
- Tables are in the platform schema, `packages/db/src/schema.ts`, with migrations in `packages/db/drizzle`.
- Posting goes through `@sentrello/db/ledger`; a journal entry that does not balance is refused.
- Tests: 19 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/accounting/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/db/ledger`, `@sentrello/db/money`, `@sentrello/db/day` (a date names a day, not an instant).
- Gives: The ledger the reports read from, and a figure for the dashboard. The Money module groups its screens with Invoicing's.

## Working on it

Issues and pull requests about this module carry the GitHub label `money`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
