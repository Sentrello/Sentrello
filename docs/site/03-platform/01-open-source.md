---
title: Open source
sidebar_position: 1
description: What the AGPLv3 lets you do with Sentrello, and what it lets you do with a module of your own.
tags: [platform, license]
---

# Open source

Sentrello is public at
[github.com/Sentrello/Sentrello](https://github.com/Sentrello/Sentrello) under
the GNU Affero General Public License v3: run it, study it, modify it, share
it. The AGPL makes one demand in return. Modify it and offer it to others over
a network, and the people using it are owed your changes, under the same
license.

## Everything is in the repository

There is no paid tier, no license key, no expiry and nothing charged per
person. (There is one ceiling: five hundred people on an instance, so a runaway
invite loop cannot fill the table.) The repository holds the whole product:

- the dashboard
- CRM, with contacts, companies, deals, custom fields and automations
- quotes, invoices, recurring invoices and payments
- double-entry bookkeeping, with bills, bank reconciliation, budgets and
  multi-currency
- embeddable forms
- accounts, roles and permissions
- the optional modules: Booking, Shop, POS, Projects, Storage, Links,
  Newsletter, Subscriptions, Documentation and SEO

All of it is under the AGPL, and none of it checks in with us to keep running.

## Modules of your own

A **module linking exception** at the top of `LICENSE` lets you build a module
against `@sentrello/module-sdk`, load it into Sentrello, and license and sell
that module on whatever terms you choose. Changes to Sentrello itself stay
copyleft. See [Extending Sentrello](/platform/extensible) for how that works in
practice.

## Contributing

Development runs on Bun against a real PostgreSQL, so `bun test` exercises
every test against an actual database rather than against mocks. `CONTRIBUTING.md`
in the repository covers the house style, what a good pull request looks like,
and the sign-off.

Every commit needs a `Signed-off-by` line, which `git commit -s` writes for
you. No contributor agreement to sign, no form to fill in. The sign-off is the
whole of it.

Found a security problem? Email
[security@sentrello.com](mailto:security@sentrello.com) rather than opening a
public issue. [Security](/platform/security) explains why.
