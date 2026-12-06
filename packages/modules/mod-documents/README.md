# Storage

`@sentrello/mod-documents`

Where the business keeps its files: folders, versions, a trash, shares and upload links. It also warns before a file with an expiry date lapses unnoticed. The guide for people using it: [storage.md](../../../docs/site/05-modules/storage.md).

## Where things are

- Routes: `/api/documents`; public `/documents/shared` and `/documents/upload`. Entry: `src/index.ts`; shares in `src/shares.ts`, expiry in `src/expiry*.ts`.
- Jobs: `documents-expiry-notices`, `retention`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_documents`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 18 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-documents/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The CRM (`requires: ["crm"]`), `@sentrello/email`.
- Gives: Contact links, search and a dashboard summary.

## Working on it

Issues and pull requests about this module carry the GitHub label `storage`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
