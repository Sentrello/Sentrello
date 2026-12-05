# Archive

`@sentrello/module-archive`

Takes years of old records off your server, keeps them safe somewhere you choose, and puts them back if you ever need them. It states the country's retention floor up front instead of only refusing you later. The guide for people using it: [archiving.md](../../../docs/site/06-running/archiving.md).

## Where things are

- Routes: `/api/archive`, in `src/index.ts`; destinations in `src/destinations.ts`, runs in `src/runs.ts`.
- Permissions: `archive:read`, `create`, `delete`, `connect`.
- Screens live in the shared web app, `apps/web/src/routes`.
- The archiving itself lives in `packages/db/src/archive.ts`.
- Tests: `src/index.test.ts`, and `packages/db/src/archive*.test.ts`.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/archive/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/db/archive` and `@sentrello/db/ledger`.
- Gives: A Settings screen, Archive and storage. Nothing else consumes it.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: archive`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
