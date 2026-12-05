# Booking

`@sentrello/mod-scheduling`

Lets people book time with you without the back-and-forth: services, hosts, schedules, seats, recurring bookings, reminders and calendar feeds. The guide for people using it: [booking.md](../../../docs/site/05-modules/booking.md).

## Where things are

- Routes: `/api/scheduling`, `/api/booking`; public `/book`, `/book/:serviceId`, `/booking/manage` and `/booking/embed.js`. Entry: `src/index.ts`; slots in `src/slots.ts`.
- Jobs: `reminders`, `backfill-account-links`, `calendars`.
- Tables: `src/schema.ts`. Migrations: `drizzle/`, kept in their own history table, `__drizzle_migrations_scheduling`.
- Screens: `ui/src`, built by `bun run build:ui` in this folder.
- Tests: 30 `src/*.test.ts` files.

## Run just its tests

```bash
bun test --timeout 30000 packages/modules/mod-scheduling/
```

They need a PostgreSQL database of their own, with `DATABASE_URL` pointing at it and `bun run db:migrate` run against it once. [CONTRIBUTING.md](../../../CONTRIBUTING.md) has the commands. The timeout is the one `bun run test` uses. If a run fails with 404s or conflicts that have nothing to do with your change, the database has leftovers from an earlier run: drop it, create it again and migrate.

## What it uses, and what it gives

- Uses: The CRM (`requires: ["crm"]`), `@sentrello/email`.
- Gives: Contact links, search, a dashboard summary and an account-page section.

## Working on it

Issues and pull requests about this module carry the GitHub label `booking`. The rules (sign-off, money in cents, `organizationId` on every query, tests that can fail) are in [CONTRIBUTING.md](../../../CONTRIBUTING.md), and they apply here as everywhere.
