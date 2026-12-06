# Money

`@sentrello/module-money`

Not a feature of its own. It puts Invoicing and Accounting under one Money heading in the menu, and answers for either when a module asks for "money". The guide for people using it: [money.md](../../../docs/site/02-core/money.md).

## Where things are

- Everything is in `src/index.ts` and `src/books.ts`: it wraps the two modules and re-homes their nav entries.
- Schema: none.
- Tests: `src/books.test.ts`.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/money/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/module-invoicing` and `@sentrello/module-accounting`.
- Gives: The `money` module id. Shop, pro-core and pro-accounting require it.

## Working on it

Issues and pull requests about this module carry the GitHub label `money`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
