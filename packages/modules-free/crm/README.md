# CRM

`@sentrello/module-crm`

Contacts, companies and the work in progress against them: deals, tasks, attachments and saved views. Forms on your own website land here as contacts, and merging two contacts carries the other modules' records across. The guide for people using it: [crm.md](../../../docs/site/02-core/crm.md), [forms.md](../../../docs/site/02-core/forms.md), [lists.md](../../../docs/site/02-core/lists.md).

## Where things are

- Routes: `/api/contacts`, `/api/companies`, `/api/deals`, `/api/tasks`, `/api/forms`, `/api/views`, `/api/crm`, and the public `/api/embed`, `/embed.js` and `/unsubscribe/:token`, all in `src/index.ts` and its neighbours.
- Jobs: `webhooks`, `form-uploads-retention`.
- Schema: `packages/db/src/crm.ts` and `schema.ts`; migrations in `packages/db/drizzle`.
- Screens live in the shared web app, `apps/web/src/routes`.
- Tests: 31 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules-free/crm/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: Newsletter's opt-out, only when that module is loaded, through `moduleService`.
- Gives: The contact every other module hangs its records on: contact links, search, attachments and `CONTACT_LINKS_RESTORE`. Documents, newsletter, scheduling, shop and pro-core all require it.

## Working on it

Issues and pull requests about this module carry the GitHub label `crm`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
