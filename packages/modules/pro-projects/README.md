# Projects

`@sentrello/pro-projects`

The work you have promised: tasks, time and budgets, tied to the customer it is for and the invoice it becomes. Projects can be shared with a customer by link. The guide for people using it: [projects.md](../../../docs/site/05-modules/projects.md).

## Where things are

- Routes: `/api/projects`, and shared pages at `/p/:token`. Entry: `src/index.ts`; tasks in `src/tasks.ts`, time in `src/time.ts`, money in `src/money.ts`.
- Job: `projects-recurring`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_pro_projects`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 15 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/pro-projects/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Invoicing (`@sentrello/module-invoicing`) and the ledger. No `requires` is declared.
- Gives: Contact links, a dashboard summary and an account-page section.

## Working on it

Issues and pull requests about this module carry the GitHub label `projects`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
