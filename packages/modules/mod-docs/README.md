# Docs

`@sentrello/mod-docs`

Publishes a documentation site or a wiki from your own repository, with versions, languages and search. It syncs on a schedule, so the site follows the repository. The guide for people using it: [docs.md](../../../docs/site/05-modules/docs.md).

## Where things are

- Routes: `/api/docs`; public pages at `/docs`, `/docs/_search` and `/docs/sitemap.xml`. Entry: `src/index.ts`; rendering in `src/render.ts`; sync in `src/sync.ts`.
- Job: `sync`, hourly and once at boot.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_docs`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 17 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-docs/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Nothing from other modules: `requires` is empty.
- Gives: A public, crawlable site and its sitemap.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: docs`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
