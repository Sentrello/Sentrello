# Invoicing

`@sentrello/module-invoicing`

Quotes, invoices, credit notes and payments, and getting paid on time. Customers get a portal link to read, accept and pay, and the tax side covers the EU OSS return, US sales tax and Canadian GST/HST and the provincial taxes. The guide for people using it: [invoicing.md](../../../docs/site/02-core/invoicing.md).

## Where things are

- Routes: `/api/invoicing`, `/api/invoices`, `/api/quotes`, `/api/einvoice`, in `src/index.ts`; the customer portal at `/portal/:token` in `src/portal.ts`; e-invoice transport in `src/einvoice*.ts`.
- Permissions: `invoicing:*`.
- Tables are in the platform schema, `packages/db/src/schema.ts`, with migrations in `packages/db/drizzle`.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: 30 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/invoicing/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/db/ledger`, `money`, `documents`, `numbering`, the tax helpers in `@sentrello/db`, and `@sentrello/email`.
- Gives: Invoices that post to the ledger, contact links, search, an account-page section and a dashboard figure. Subscriptions, projects and pro-accounting build on its invoices.

## Working on it

Issues and pull requests about this module carry the GitHub label `money`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
