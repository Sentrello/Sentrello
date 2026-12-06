# Extended bookkeeping

`@sentrello/pro-accounting`

The rest of the books beside Accounting: bank accounts and feeds, rules and reconciliation, bills and vendor credits, fixed assets, budgets, year-end close, recurring invoices and bills, and customer statements. The "pro" in the name is from before everything became open source. The guide for people using it: [accounting.md](../../../docs/site/02-core/accounting.md).

## Where things are

- Routes: `/api/bills`, `/api/bank-feeds`, `/api/bank-rules`, `/api/fixed-assets`, `/api/year-end`, plus extra `/api/accounting`, `/api/journal` and `/api/reports`. Entry: `src/index.ts`; one file per area.
- Jobs: `recurring-invoices`, `bank-feeds`, `bank-payments`, `depreciation`, `recurring-bills`.
- Schema: none of its own. Its tables are in the platform schema and migrate with core's chain.
- Screens: `ui/src`; build with `bun run build:ui`.
- Tests: 32 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/pro-accounting/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Money (`requires: ["money"]`), `@sentrello/db/ledger`.
- Gives: More reports and screens under Money. Nothing consumes it.

## Working on it

Issues and pull requests about this module carry the GitHub label `money`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
