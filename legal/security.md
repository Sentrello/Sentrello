<!--
  What leaves a Sentrello instance, what never does, how access is controlled,
  and how to report a vulnerability.

  The marketing site's security page is a component rather than markdown, so
  this is converted from what it renders. The website is the version that
  governs; if the two disagree, this is the stale one.

  Converted by hand on 1 October 2026, because the previous conversion had
  flattened every section label onto the end of the section above it, left six
  bare list markers behind, and dropped three sections — including the one
  exception to "nothing leaves your server", which is the section a prospect's
  lawyer reads first.

  Converted again by hand on 5 December 2026, when Sentrello became free and
  open source: the license check, SEO Cloud and the license server are gone,
  and the sections describing them went with them.
-->

# Where the data goes, and where it doesn't

The database runs on the customer's own server. Business data stays there. The
mechanisms below are described, not asserted — the code implementing them is
public.

## Business data stays put

Never sent to Sentrello:

- Customer records, invoices, ledger entries — everything anybody types into the instance
- User logs and system content
- Everything an instance holds. It never phones home, so there is nothing to send it with
- What you send to services you connect yourself, such as your mail provider, card processor or bank feed, goes there from your server and never through us

One request does leave on the instance's own account, and it does not come to
us.

## Asking GitHub for the newest release

The one outbound call:

- It asks GitHub whether a newer release exists, and nothing else
- Only when somebody presses the button, never on a timer
- It carries nothing about the instance: no id, no version, no key

Anything else that leaves your server goes where you sent it: a mail provider,
a card processor, a search-data account you connected yourself. None of it
goes through us.

## How access to the instance is limited

**Sign-up is shut by default.** A fresh instance is claimed once, by whoever
holds the setup token in the server's own `.env` file. After that, the only way
in is an invitation.

**Every business query is scoped to one organization,** and a test suite fails
the build if a query is written without that filter. Being honest about the
mechanism: it is a rule the code is held to, not a wall in the database. There
is no row-level security behind it — what there is, is a guard that reads every
module's queries and refuses the build when one is missing its filter.

**Roles limit what each login can see.** Nine ship ready to use — Admin,
Executive, Manager, Staff, Sales, Marketing, Accounting, Customer Service and
Customer — and you can make your own for anything they do not fit, a permission
at a time, on a screen rather than in a file.

**Your customers get a link, not an account.** An invoice, a quote, a booking:
each reaches the person it is for through a link that opens that one document.
No password to forget, and nothing else behind it — because a login that is
supposed to show somebody only their own rows is a rule that has to hold on
every query written afterwards.

**Two-factor authentication and a device list.** Turn it on per account. Each
one can also see every device it is signed in on right now, and end any of
those sessions.

**Public form endpoints are hardened.** Contact and quote forms face the open
internet by design. So they enforce an origin allow-list, rate limiting and a
honeypot.

## Sentrello's own side

Everything above describes the customer's server. Our own side is small now:
sentrello.com is a website served by Cloudflare, and there is no license
server, no account area and nothing an instance reports to. What we do keep,
our email, quotes and invoices, is listed in the [privacy policy](privacy.md).

## The tools to meet the framework — never the badge

Compliance is a property of a business, not of software: a regulator audits an
organization, its policies, its training and how it behaves, and no product
grants any of it. What Sentrello supplies is the controls, running on the
customer's own server, which is where an assessor expects to find them. The
site's [security page](https://sentrello.com/security/#compliance) lists them.

## AGPLv3 and public — read it instead of taking it on faith

The code implementing everything on this page is public under the AGPLv3.
Anything stated here can be checked directly rather than trusted.

[View the source on GitHub](https://github.com/Sentrello/Sentrello)

## Report a vulnerability

Two private routes, either is fine: open a
[draft security advisory](https://github.com/Sentrello/Sentrello/security/advisories/new)
on this repository, or email
[security@sentrello.com](mailto:security@sentrello.com) with what was found and
how to reproduce it. [SECURITY.md](../SECURITY.md) sets out what happens next
and how quickly.

Please don't open a public issue for a vulnerability — a public report is a
public exploit for everyone who has not updated yet.

For how personal and billing data is collected and handled, see the
[privacy policy](privacy.md).
