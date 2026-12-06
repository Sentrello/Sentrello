# Security

Sentrello holds a business's customer list, its invoices and its books, on a
server that business owns. Getting this wrong costs somebody their company, not
their weekend. Reports are read by a person, quickly, and taken seriously.

## Reporting a vulnerability

**Please don't open a public issue.**

Two private routes, and either is fine:

- **[Report it through GitHub](https://github.com/Sentrello/Sentrello/security/advisories/new).**
  Private vulnerability reporting is enabled on this repository, so the thread
  stays between you and us until there is a fix, and the advisory and the CVE
  come out of the same place.
- **Email security@sentrello.com**, if you would rather not use GitHub.

Either way: what you found and how to reproduce it. A proof of concept, a curl
command, or a failing test all help; so does telling us what you think the
impact is, even roughly.

You can expect:

|                         |                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------- |
| First reply             | Within 2 working days                                                                   |
| Assessment and severity | Within 7 days of the first reply                                                        |
| Fix released            | As fast as severity warrants — a remote hole in a released version is a same-week patch |
| Credit                  | Named in the release notes, if you want to be                                           |

If you don't hear back within a week, please chase — a report that fell into a
spam folder is our failure, not yours.

## Scope

**In scope** — this repository, the published container image
(`ghcr.io/sentrello/core`), the installer and `sentrello` command in `deploy/`
and attached to each release, and `sentrello.com`.

Findings we particularly want:

- Anything that reads or writes another organization's data. Every business
  table is `organizationId`-scoped and that boundary is the one that must never
  leak.
- Authentication and session handling — sign-in, invitations, the first-run
  claim, password reset, two-factor, session revocation.
- The public routes that answer webhooks and share links. Each is
  authenticated by a signature or a token of its own, and a way past one is a
  real finding.
- The public form endpoints. They are internet-facing by design and carry an
  origin allow-list, rate limiting and a honeypot.
- Anything that lets a lower-privileged role act as a higher one, or reach a
  route its permissions do not cover.

**Out of scope** — findings against a third party we merely integrate with;
reports produced by a scanner with no demonstrated impact; missing headers or
weak TLS on somebody's own self-hosted instance, which is theirs to configure;
social engineering; and denial of service by simply sending a great deal of
traffic.

Please don't test against an instance you don't own. If you need a target, the
installer will give you your own in a few minutes.

## What the design already assumes

Worth knowing if you are reading the code rather than probing a server:

- **Sign-up is closed by default.** A fresh instance is claimed once by its
  owner using a setup token written into the server's own environment; after
  that, people join by invitation. Open registration is opt-in.
- **Every business query is scoped by organization at the data layer**, not by
  the route remembering to. Platform-wide tests assert this rather than
  trusting it.
- **Loading a module and using it are separate checks.** Modules load from
  the built-in list plus whatever the operator puts in the bundles folder, and
  every route still checks the caller's permission on its own. A module being
  present never grants anybody anything.
- **A bundle is trusted code.** Anything in the bundles folder runs inside the
  app process with its full privileges, so installing one is the operator's
  decision to trust its author. A flaw in a third-party bundle is for that
  bundle's author.
- **Money is integer cents and the ledger is double-entry.** Every financial
  event posts a balanced journal entry or throws. A bug that lets an unbalanced
  entry through is a security bug in our book, not a rounding complaint.
- **Signature comparison is constant-time**, everywhere it happens.
- **An instance never contacts Sentrello.** There is no license check, no
  registration and no usage report. The only call it makes on its own behalf
  is asking GitHub for the latest release number, and only when somebody
  presses the button in Settings. Customer records go only to the services the
  business connects itself.

The full argument, threat model, trust boundaries and the known gaps included,
is in the [assurance case](docs/site/03-platform/07-assurance-case.md).

## Supported versions

Security fixes land on the **latest release**, and `sentrello update` is the
supported way to take them. 2.0.0 is the first open-source release; versions
before it are not supported. There is no long-term-support branch; if that
changes, it will be described here.

## Hardening your own instance

[Running it yourself](docs/self-hosting.md) covers TLS, backups, updates and
what an instance does and does not send anywhere. Two things are worth doing on
day one whatever else you skip: put a reverse proxy with a real certificate in
front of it, and check that your backups restore.
