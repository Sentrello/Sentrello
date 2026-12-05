# Customer account page

`@sentrello/module-account`

One private page a business's customer opens from a link, to see what they have with you in one place. The sections on it come from the other modules an instance has loaded, and a customer can print any of them or save it as a PDF. It has no page of its own in `docs/site` yet; the sections belong to the modules that add them.

## Where things are

- Route: `/account/:token`, with an optional section and a print view, in `src/index.ts`. No session: the customer's portal link is the credential.
- Schema: none of its own. It resolves the link through `@sentrello/db/portal`.
- Tests: `src/index.test.ts`.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/account/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: `@sentrello/db/portal` for the contact behind a link; `registerAccountSection` from the SDK.
- Gives: The page itself. Sections arrive from invoicing, newsletter, scheduling, shop, subscriptions and pro-projects.

## Working on it

Issues and pull requests about this module carry the GitHub label `module: account`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
