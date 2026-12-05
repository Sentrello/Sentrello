# Dashboard

`@sentrello/module-dashboard`

The first screen after sign-in. It counts what costs money to ignore, such as an invoice past its date, a quote nobody answered or a follow-up due yesterday, and lets each module add a panel of its own. The guide for people using it: [dashboard.md](../../../docs/site/02-core/dashboard.md).

## Where things are

- Routes: `/api/dashboard`, in `src/index.ts`; layout in `src/layout.ts`, health in `src/health.ts`.
- Permission: `dashboard:read`.
- Schema: none of its own; it reads invoices, quotes and tasks from the platform tables.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: five `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/dashboard/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Summaries the other modules register, and `@sentrello/db/ledger`, `day` and `timezone`.
- Gives: The dashboard screen. Other modules add their figures to it through `registerSummary`.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: dashboard`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
