# Profile

`@sentrello/module-profile`

A signed-in person's own corner: their preferences, which columns they like on a list, and the devices they are signed in on. The guide for people using it: [users-and-access.md](../../../docs/site/02-core/users-and-access.md).

## Where things are

- Route: `/api/profile`, in `src/index.ts`; columns in `src/columns.ts`, preferences in `src/preferences.ts`.
- Schema: `userPreferences` in the platform schema.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: three `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/profile/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/auth` for the session, `@sentrello/email`.
- Gives: Saved column choices per person.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: profile`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
