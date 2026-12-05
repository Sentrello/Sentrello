# SEO

`@sentrello/mod-seo`

Search visibility: keywords, rank tracking, site audits, clustering and shareable reports, so you can tell whether you are being found. The guide for people using it: [seo.md](../../../docs/site/05-modules/seo.md).

## Where things are

- Routes: `/api/seo`, and `/seo-report/:token`. Entry: `src/index.ts`; the keyword-data provider is in `src/provider.ts`, with its API key set in the module's own settings; an MCP endpoint in `src/mcp.ts`.
- Jobs: `seo-watch`, `seo-rank-tracking`, `seo-audit-collect`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_mod_seo`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 11 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-seo/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: No required modules.
- Gives: Contact links, a dashboard summary, and an MCP endpoint at `/api/seo/mcp`.

## Working on it

Issues and pull requests about this module carry the GitHub label `seo`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
