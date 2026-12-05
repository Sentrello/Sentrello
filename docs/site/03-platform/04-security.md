---
title: Security
sidebar_position: 4
description: What leaves a Sentrello instance, what never does, and where to report a vulnerability.
tags: [platform, security]
---

# Security

## Where the data lives

The database runs on your own server. Customer records, invoices, ledger
entries and user logs are never sent to Sentrello. The only places they go are
the ones you connect yourself: the mail provider that delivers an invoice you
send, a payment processor, a bank feed, a tax authority.

An instance never has to contact Sentrello at all. There is no license check,
no registration and no usage report, and nothing stops working if it never
reaches the internet.

**Checking for a newer version.** An instance makes this call only when
somebody presses the button in **Settings → Updates**, and it asks GitHub for
the public release number carrying nothing at all: no key, no instance id, not
even the version you are on.

The SEO module needs search data that nobody self-hosts, so it talks to a
search-data provider. You connect your own provider account, and the domains
and keywords you research go from your instance to that provider directly,
never through Sentrello. No other module sends anything to Sentrello.

If this project disappeared tomorrow, your instance would keep running exactly
as it does today. There is nothing of ours for it to wait on.

## The operational boundary

- The installer generates the instance's own database password and signing
  secrets. Nothing ships with a default.
- The app listens only on the server itself. TLS is yours to put in front of
  it: your reverse proxy, **your** certificate, not one issued or held by
  Sentrello.
- Every update takes a database backup before it starts, and stops if the
  backup fails. Only `sentrello update --no-backup` skips it, and you have to
  type that.
- Sign-up is closed by default. A fresh instance is claimed once, using a setup
  token from the server's own `.env` file. A server with no token refuses to be
  claimed at all, unless it is a development copy on a `localhost` address.
- Roles, two-factor authentication and a per-account device list limit what each
  login can do.

Accounts are not charged per seat, so giving every employee one of their own
costs nothing. That matters more than it sounds: an audit
trail only means something when nobody is sharing a login.

## Reporting a vulnerability

Email [security@sentrello.com](mailto:security@sentrello.com) with what you
found and how to reproduce it. Please do not open a public issue for a
vulnerability report.

Everything asserted on this page is implemented in code
that is public under the AGPLv3, so each statement can be checked rather than
taken on trust.
The [assurance case](/platform/assurance-case) does that checking for you:
the threat model, the trust boundaries, and the file behind each claim.
