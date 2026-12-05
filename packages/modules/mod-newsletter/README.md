# Newsletter

`@sentrello/mod-newsletter`

Mailing lists, campaigns, forms and segments, with double opt-in, bounces and unsubscribes handled the way the law expects. The guide for people using it: [newsletter.md](../../../docs/site/05-modules/newsletter.md).

## Where things are

- Routes: `/api/newsletter`; public `/newsletter/subscribe`, `/confirm`, `/unsubscribe`, `/view`, `/privacy`, and `/api/embed`. Entry: `src/index.ts`; sending in `src/sending.ts`, bounces in `src/bounces.ts`.
- Jobs: `send`, `vacuum`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_newsletter`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 24 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-newsletter/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The CRM (`requires: ["crm"]`) for subscribers; `@sentrello/email`.
- Gives: `MARKETING_OPT_OUT`, which the CRM reads, plus contact links and an account-page section.

## Working on it

Issues and pull requests about this module carry the GitHub label `newsletter`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
