# CRM and invoicing extras

`@sentrello/pro-core`

What sits on top of the CRM and Money: workflows (when this happens, do that), a connected mailbox, custom fields and formulas, notes, and a trash that can restore deleted contacts. The "pro" in the name is from before everything became open source. The guide for people using it: [automations.md](../../../docs/site/02-core/automations.md), [crm.md](../../../docs/site/02-core/crm.md).

## Where things are

- Routes: `/api/workflows`, `/api/mailbox`, `/api/notes`, plus extras under `/api/crm` and `/api/contacts`. Entry: `src/index.ts`; engine in `src/workflow-engine.ts`, mailbox in `src/mailbox.ts`.
- Jobs: `sweep-workflows`, `sweep-mailboxes`, `purge-deleted-crm`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_pro_core`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 33 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/pro-core/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The CRM and Money (`requires: ["crm", "money"]`); `@sentrello/module-settings`; the CRM's `CONTACT_LINKS_RESTORE`.
- Gives: Workflow triggers and steps, search, a dashboard summary and contact links.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: pro-core`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
