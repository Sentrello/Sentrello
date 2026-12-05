# Links

`@sentrello/mod-links`

Short links on your own domain, and what became of the people who followed them: clicks, sign-ups and sales, with QR codes and password-gated links. The guide for people using it: [links.md](../../../docs/site/05-modules/links.md).

## Where things are

- Routes: `/api/links`, and the public redirect (`/l/:key`, or `/:key` on a link domain). Entry: `src/index.ts`; redirect in `src/redirect.ts`; reports in `src/analytics.ts`.
- Jobs: `webhooks`, `links-salts`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_pro_links`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 21 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-links/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: No required modules.
- Gives: Contact links and webhooks.

## Working on it

Issues and pull requests about this module carry the GitHub label `links`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
