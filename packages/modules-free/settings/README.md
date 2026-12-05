# Settings

`@sentrello/module-settings`

Your business details, currency, tax, email and payments, plus the privacy and compliance screens and the check for a newer release. It also starts a new instance's setup checklist. The guide for people using it: [configure.md](../../../docs/site/01-getting-started/configure.md).

## Where things are

- Routes: `/api/settings`, `/api/payments`, `/api/privacy`, `/api/compliance`, `/api/tax-regimes`, in `src/index.ts`, `payments.ts`, `privacy.ts`, `compliance.ts`.
- Permissions: `settings:*`.
- Tables are in the platform schema, `packages/db/src/schema.ts`, with migrations in `packages/db/drizzle`.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: six `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/settings/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/db/payments`, `tax-regimes`, `timezone`, `@sentrello/email`.
- Gives: The organization's timezone, country and currency, which other modules read, and a payment-webhook handler (`src/payment-webhook.ts`).

## Working on it

Issues and pull requests about this module carry the GitHub label `module: settings`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
