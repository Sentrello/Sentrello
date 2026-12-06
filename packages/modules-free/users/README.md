# Users

`@sentrello/module-users`

Who is on this instance and what each person may do: people, invitations, groups, roles and policies, sessions, sign-in methods, API keys and an events log. No other module invents accounts or permissions; they all go through here. The guide for people using it: [users-and-access.md](../../../docs/site/02-core/users-and-access.md).

## Where things are

- Routes: `/api/users`, `/api/invitations`, in `src/index.ts`, with one file per area (`people.ts`, `groups.ts`, `roles.ts`, `sessions.ts`, `sso.ts`, `api-keys.ts`).
- Everything sits behind `settings:update`.
- Schema: auth tables in `packages/db/src/auth-schema.ts`, the rest in `schema.ts`.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: 20 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/users/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/auth` (Better Auth) and `@sentrello/email`.
- Gives: The roles and permissions every `requirePermission` call checks, and API keys.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: users`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
