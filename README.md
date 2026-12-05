<p align="center">
  <img src="docs/images/sentrello-header.gif" alt="Sentrello" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL v3" src="https://img.shields.io/badge/license-AGPL--3.0-2f6f62"></a>
  <a href="https://github.com/Sentrello/Sentrello/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Sentrello/Sentrello/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/Sentrello/Sentrello/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/Sentrello/Sentrello/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/Sentrello/Sentrello"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/Sentrello/Sentrello/badge"></a>
  <a href="https://www.bestpractices.dev/projects/17498"><img alt="OpenSSF Best Practices" src="https://www.bestpractices.dev/projects/17498/badge"></a>
  <a href="https://bun.sh"><img alt="Bun 1.3.14" src="https://img.shields.io/badge/bun-1.3.14-000000"></a>
  <a href="https://www.postgresql.org/"><img alt="PostgreSQL 17" src="https://img.shields.io/badge/postgres-17-336791"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript strict" src="https://img.shields.io/badge/typescript-strict-3178c6"></a>
  <br>
  <a href="https://github.com/orgs/Sentrello/packages"><img alt="Container image" src="https://img.shields.io/badge/image-ghcr.io%2Fsentrello%2Fcore-0db7ed"></a>
  <img alt="Self-hosted" src="https://img.shields.io/badge/hosting-self--hosted-2f6f62">
  <img alt="Free and open source" src="https://img.shields.io/badge/price-free-2f6f62">
  <a href="#project-status"><img alt="Status: stable, v1" src="https://img.shields.io/badge/status-stable%20v1-2f6f62"></a>
  <a href="SECURITY.md"><img alt="Security policy" src="https://img.shields.io/badge/security-policy-555555"></a>
</p>
<div id="user-content-toc">
<ul align="center" style="list-style: none;">

# **Run your whole business on software you actually own.**

</ul>
</div>
<p align="center">
  Sentrello is a Unified Business Management Platform (UBM) for small businesses: CRM, Accounting, Booking, Shop, Subscriptions, Projects, Links, Newsletter, Documentation, Storage and SEO.<br>
  Free and open source, every module of it. Turn on the ones you need and leave the rest put away.<br>
</p>
<div align="center">

### **One Server, Every Module, No Per-Person Charge**

</div>

---

## Install

On any Linux server with Docker or Podman:

```bash
V=2.0.0-rc.4
curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v$V/install.sh | SENTRELLO_VERSION=$V bash
```

**Podman needs a compose provider** — `dnf install podman-compose`, `apt
install podman-compose`, or `pip3 install podman-compose`. Podman stopped
bundling one, and the installer will tell you the same thing if it is missing.

The installer asks two things, a domain and an administrator email, then
generates its own database password and signing secrets, starts PostgreSQL and
the app, and runs migrations. A few minutes later you have a working instance. Put a reverse proxy
with TLS in front of it and you're done.

Prefer to look before you run a script? It's
[`deploy/install.sh`](deploy/install.sh), the same file every release carries.
The image is `ghcr.io/sentrello/core` (amd64 and arm64), built from
[`deploy/Dockerfile`](deploy/Dockerfile) with every module already in it.

Manage it afterwards with `sentrello status | update | rollback | backup |
restore | logs`. Updates can also be applied from Settings, and every update
takes a database backup before it starts and refuses to continue without one
unless you say `--no-backup`.

**[Running it yourself](docs/self-hosting.md)** covers TLS, email, backups,
updates and what to look at when something is wrong — including exactly what an
instance does and does not send anywhere.

---

## Why this exists

Look at what a five-person business pays for today. A CRM at $25 a seat. An
invoicing tool at $30. A bookkeeping subscription at $40. A forms product at
$20. None of them speak to each other, so somebody re-types the same customer
four times and the books are always two weeks behind. Then you hire a sixth
person and every one of those bills goes up again.

The usual dodge is to share one login. That works right up until you need to
know who changed the invoice.

**Sentrello is the whole thing, on one server, free, with as many people as
you like.** Raise an invoice and it is in the ledger before you close
the tab. A form on your website drops a lead into the pipeline you actually
look at. The profit and loss is computed from journal entries, so it is right
by construction rather than right because somebody reconciled a spreadsheet on
Friday.

And the database is yours. Not "exportable" — **yours**, on your machine, in
PostgreSQL, queryable with `psql` at two in the morning if that is what the
accountant needs. If this project vanished tomorrow, your instance keeps
running and your data keeps being readable.

- **Give everyone their own account,** with the permissions their job needs,
  because it costs nothing to do so. Audit trails only work when people sign in
  as themselves.
- **Nothing about your customers reaches us.** An instance never phones home.
  The one call it makes on its own account is asking GitHub whether a newer
  release exists, and only when you press the button.
- **Free means all of it.** No trial, no key, nothing that expires, and no
  edition with the good half held back. What we ask in return is the
  "Powered by Sentrello" line on the pages your customers see.
- **Grow by module, not by seat.** Turn on a shop, a booking diary or a
  newsletter when the business needs one. The rest stay out of your sidebar
  until you want them.

One command puts it on a $6 VPS. Go and take it for a walk.

---

## What it looks like

Every screenshot in the documentation is a real instance, captured by an
automated run against a live server. Nothing is a mock-up.

![Money owed, overdue invoices, pipeline value and the server's own health](docs/images/dashboard.png)

**[Take the tour →](https://docs.sentrello.com/docs/getting-started/what-it-looks-like)**
— the dashboard, CRM, quotes and invoicing, accounting, forms, roles and
settings, screen by screen.

---

## What's in it

**The platform** is what every instance runs: the dashboard, CRM with custom
fields and automations, quotes and invoices with recurring schedules and
online card payments, and double-entry accounting with bills, bank feeds and
reconciliation, budgets, fixed assets and multi-currency. Users, roles and
settings sit underneath all of it.

**The tax work comes with it.** The UK VAT return in the nine boxes Making Tax
Digital expects, the Canadian GST/HST return, US sales tax with the state nexus
thresholds, the EU One Stop Shop return, and a structured EN 16931 e-invoice.
Every one of those is computed from the ledger.

**[What each part does →](https://docs.sentrello.com/docs/core)**

---

## The optional modules

Each is a whole application, not a feature, and each is built so another
module can consume what it produces: the Shop's orders reach Accounting, a
booking becomes an invoice. They're all in this repository and in every
install. An administrator turns one on from **Settings → Modules**, and puts
it away the same way.

| Module                                                                     | What it is                                                                                          | Status               |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------- |
| **[Booking](https://docs.sentrello.com/docs/modules/booking)**             | Diary, availability, who takes which appointment, and a page customers book themselves on           | Included             |
| **[Shop](https://docs.sentrello.com/docs/modules/shop)**                   | Products, stock by location, storefront, checkout and payments                                      | Included             |
| **[Subscriptions](https://docs.sentrello.com/docs/modules/subscriptions)** | Plans, subscribers, trials, pauses, and a customer who can change or cancel their own               | Included             |
| **[Projects](https://docs.sentrello.com/docs/modules/projects)**           | Projects, tasks, boards, milestones, and the hours that become invoice lines                        | Included             |
| **[Links](https://docs.sentrello.com/docs/modules/links)**                 | Short links on your own domain, and the click → signup → sale chain                                 | Included             |
| **[Newsletter](https://docs.sentrello.com/docs/modules/newsletter)**       | Lists, segments, templates, campaigns and delivery                                                  | Included             |
| **[Documentation](https://docs.sentrello.com/docs/modules/docs)**          | Publishes your own documentation site                                                               | Included             |
| **[Storage](https://docs.sentrello.com/docs/modules/storage)**             | Folders, versions, sharing and retention, with warnings before a certificate lapses                 | Included             |
| **[SEO](https://docs.sentrello.com/docs/modules/seo)**                     | Keyword research, rank tracking, audits, backlinks, competitors. See below                          | Included             |
| **[POS](https://docs.sentrello.com/docs/modules/pos)**                     | Ring up a sale in person, take the money, and the books are written without anybody typing it again | Included, needs Shop |
| **HR**                                                                     | Records for the people who work for you, and the time off they take                                 | Being built          |
| **Helpdesk**                                                               | Customer questions arriving as tickets in a queue, rather than into one person's inbox              | Being built          |

**The POS is the youngest of them.** It has the cash controls a till needs
(void, refund, comp, discount, a blind drawer count, a receipt and the closure
it printed), a card reader the till drives, table service with floors and
sections, a kitchen pass, tips and service charges, a per-person shift report,
a customer-facing screen, a rehearsal mode that posts nothing, and receipt and
kitchen printers. What it doesn't have yet: routing a chit between kitchen
stations, a printer plugged in by USB rather than reached over a network, and
fiscalisation. That last one is permanent, so the POS isn't for markets that
require a certified device.

**HR and Helpdesk are being built, and aren't dated.** Neither has code yet,
so anything said about them here beyond what they're for would be a guess.

---

## SEO, and the one thing it does differently

Every other module runs entirely on your server. SEO can't: keyword volumes,
rankings and backlink graphs come from a search-data provider, because nobody
self-hosts a search index.

So you connect your own provider account in the module's settings, and your
server talks to them directly. Nothing passes through us, and until an account
is connected the module tells you that's what it's waiting for.

**[What the module does →](https://docs.sentrello.com/docs/modules/seo)**

---

## Architecture

A **modular monolith**: one deployable service that discovers feature modules at
startup. One container to run and one database to back up — the right trade for
a business with no operations team.

Every feature implements the same contract:

```ts
import { defineModule } from "@sentrello/module-sdk";

export default defineModule({
  id: "crm",
  register(ctx) {
    ctx.registerNav({ id: "crm", label: "CRM", group: "Sales", order: 10 });
    ctx.app.get(
      "/api/contacts",
      requireSession(),
      requirePermission({ crm: ["read"] }),
      handler,
    );
  },
});
```

A module an administrator can switch on and off says `optional: true`, and one
that needs another says so in `requires` (the POS names the Shop); the loader
starts nothing whose requirement is missing. Permissions are checked on every
route, on the server. A screen hiding a button is a convenience; the route
decides.

| Layer     | Choice                                                          |
| --------- | --------------------------------------------------------------- |
| Runtime   | Bun 1.3.14, TypeScript strict                                   |
| API       | Hono                                                            |
| Database  | PostgreSQL 17 with Drizzle ORM                                  |
| Auth      | Better Auth — email/password, optional Google, org-scoped roles |
| Jobs      | pg-boss, inside Postgres (no Redis)                             |
| Front end | React, Vite, TanStack Query, Tailwind                           |
| Deploy    | Docker Compose, multi-arch                                      |

Two rules the codebase does not bend on: **money is integer cents**, never
floating point, with tax rates in integer millionths (Quebec's 9.975% QST is
exactly `99750`); and **bookkeeping is
double-entry**, so every financial event posts a balanced journal entry or
throws, and every report is computed from the ledger rather than summed from the
invoice table.
**[Why, and what it means for your books →](https://docs.sentrello.com/docs/core/money)**

---

## Development

```bash
bun install
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL
bun run db:migrate
bun run dev                                       # API + web
```

The tests want a database of their own — they truncate tables, and the gate
refuses to point at the one you are clicking around in:

```bash
docker compose -f docker-compose.dev.yml exec -T postgres \
  createdb -U sentrello sentrello_t_core
export DATABASE_URL=postgres://sentrello:sentrello@localhost:5432/sentrello_t_core

bun test          # every test runs against a real PostgreSQL, not mocks
bun run typecheck
bun run lint
```

Requires [Bun 1.3.14](https://bun.sh) exactly and a Docker runtime.
[CONTRIBUTING.md](CONTRIBUTING.md) covers the DCO sign-off, the house style and
what a good pull request looks like.

---

## Project status

**Stable since 1 October 2026.** The version number stopped being a warning
that day. The platform is built and tested, the install path works end to end
on both Docker and Podman, and a release does not go out until every test is
green on a database created that morning.

What that does not mean is that it has been run by a large number of
businesses, because it has not. Expect rough edges and please report them —
an early release fixed the Podman path because somebody hit it, and two faults
in 1.0.0 were found and patched the same night by installing it here from
nothing, the way a stranger would.

Live bank feeds are in: a business connects its bank through a data provider
and transactions arrive on their own, alongside the CSV import that is
still there for anyone who would rather not connect anything.

E-invoices are **built, not proven**. The documents this produces carry the EN
16931, Peppol BIS Billing 3.0 and XRechnung 3.0 customisation identifiers, and
the shapes that matter were put through the official validator by hand and
passed — a run on a day, not a step in every build. The network leg exists too:
connect an access point of your own, test it from the settings screen, and an
invoice has a control for it. What has not happened yet is one document making
the round trip on the live network, so that is not claimed until it has.

That gap will not close here, and the reason is worth knowing because it is
also the way round it: an access point issues a test account to the business
holding the contract with them, and Sentrello holds none and does not intend
to. We asked for one and were told exactly that. So ask your own provider for a
sandbox key when you open the account, walk it, and read what comes back before
a real invoice depends on it.

Not yet available, and not promised on any date: sync with other accounting
software, and mobile apps.

**Markets:** the United States first, then Canada, the United Kingdom and the
EU. That is a scoping decision, not a shipping restriction — it decides which
tax regimes and statutory features exist at all. **Italy and Poland are
deliberately outside it**: both require every business to file through a
national e-invoicing system, and half-supporting one of those would be worse
than saying plainly that we do not.

---

## Security

Found a vulnerability? **Please don't open a public issue** — email
`security@sentrello.com`. [SECURITY.md](SECURITY.md) has the scope, the response
times you can expect, and what the design already assumes.

---

## License

[GNU AGPLv3](LICENSE). You may run, study, modify and share this software. If
you modify it and offer it to others over a network, you must publish your
changes under the same license.

**Modules are exempt, on purpose.** A [module linking exception](LICENSE) at
the top of the license lets you write a module against `@sentrello/module-sdk`,
load it into Core, and license and sell that module on whatever terms you like.
Core itself stays AGPL — modify Core and those changes are still copyleft — but
the module you wrote is yours.

Every module in this repository, the optional ones included, is AGPL like the
rest.

Built by [Sentrello LLC](https://sentrello.com).
