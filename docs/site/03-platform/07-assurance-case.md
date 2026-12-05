---
title: Assurance case
sidebar_position: 7
description: Why Sentrello's security requirements hold, argued from the code, with the file to check for every claim.
tags: [platform, security]
---

# Assurance case

This page argues that Sentrello meets its security requirements, and points at
the code that makes each part of the argument true. Paths are relative to the
root of [the repository](https://github.com/Sentrello/Sentrello); a line number
is where the mechanism starts on the day this was written, so search for the
name if it has moved.

[Security](/platform/security) says what leaves an instance and what never
does. [Architecture](/platform/architecture) draws the path a request takes.
This page assumes both and does not repeat them.

## Security requirements

An instance holds one business's customer list, invoices and books, on a server
that business owns. Four things must hold.

- **Confidentiality.** A business's records are read only by its own people,
  each within their role, and by nobody outside the instance except the
  services the business itself connects.
- **Integrity of the ledger.** Every financial event posts a balanced
  double-entry journal entry, and nothing writes money around the ledger.
- **Availability to the owner.** The owner can reach and run their instance
  without depending on us, and one slow or hostile caller cannot take it away
  from everybody else.
- **Accountability.** Changes to who may do what are recorded, by whom and
  when, in a log that shows when it has been edited.

## Threat model

### Who attacks, and how

**Anonymous people on the internet.** Some of the product is public on purpose:
the shop and checkout, the booking page, newsletter and CRM forms embedded on
the business's own website, share links for invoices and documents, the
customer portal, and inbound payment webhooks. Anybody can send these whatever
they like, as often as they like. What they want is another customer's data,
free goods, a forged payment, or a way to plant content that runs later.

**Signed-in staff going past their role.** A bookkeeper who calls the API for
a route their screen hides, or a member who names a record by id that they
were never shown.

**A stolen session or API key.** Somebody holding a cookie or a key that is not
theirs, through a shared computer, a phished password or a leaked script.

**Hostile input that reaches somewhere dangerous later:**

- a URL typed into a webhook or workflow step, sent from inside the server's
  network (server-side request forgery);
- text stored now and shown later in a browser (cross-site scripting);
- a name entered on a public form that becomes a formula when a CSV export is
  opened in a spreadsheet;
- an uploaded file that is not what it claims, or an image built to exhaust
  memory when decoded.

**A compromised integration provider.** A payment processor, bank feed, mail
service or tax authority that answers slowly, never, or with something
malicious.

**The supply chain.** A poisoned dependency, a tampered container image, or a
release built from something other than the tagged source.

### Out of scope

- **The operator, and anyone with root on the host.** They can read the
  database and the `.env` file. Nothing an application does survives that.
- **A third-party module the operator installs.** Bundles run inside the app
  process with its full privileges. Installing one is a decision to trust its
  author, in the same way as installing any other software on the server.
- **The operator's TLS proxy.** The app listens on `127.0.0.1` and expects a
  reverse proxy in front of it. Its certificate, its TLS settings and HSTS
  belong to that proxy.
- **Volumetric denial of service.** Rate limits and body limits stop one caller
  starving the instance; a flood big enough to fill the link is for the network
  in front of it.

## Trust boundaries

| Boundary | What crosses it | What is checked there |
|---|---|---|
| Browser to server | Every request, with a session cookie or an API key | Session or key, membership, the idle limit, then `requirePermission` per route |
| Public routes to signed-in routes | Requests with no session at all | Each public route is listed, and authenticated by something of its own: a token, a signature, an origin allow-list |
| Inbound webhooks | Payment and mail-provider events | Signature over the raw body, with a time window, and de-duplication by event id |
| Outbound integrations | Calls to providers and to URLs staff type | Private-address refusal, no redirects, a deadline on every call |
| App container to database to host | SQL, files under `data/` and `bundles/` | One database client, parameterised queries, a statement timeout; a non-root container user |
| App to host, for updates | A version number the app writes to a file in its data folder | A systemd unit on the host reads it as untrusted input and runs `sentrello update` (`deploy/update-agent.sh`); the app is never given the container engine's socket |
| Core to third-party bundles | Module code loaded at startup | None beyond the module contract: a bundle is trusted (see Known gaps) |
| Source to release | Tagged commits becoming images and installers | Pinned actions, signed images and checksums, SBOM, build provenance |

## Secure design principles

We use Saltzer and Schroeder's principles as the checklist.

**Least privilege.** Every signed-in route declares the permission it
needs with `requirePermission` (`packages/auth/src/hono.ts:526`), and roles are
built from those permissions (`packages/auth/src/permissions.ts`). An API key
carries its own permission list and is also limited to what its maker may do
today, so a key never outlives a demotion. The container runs as the
unprivileged `bun` user (`deploy/Dockerfile:72`), and the installer binds the
app to `127.0.0.1` only (`deploy/install.sh:543`) with no published port for
the database.

**Fail-safe defaults.** Sign-up is closed. A fresh instance is claimed once,
with a setup token the installer generates (`deploy/install.sh:370`) and the
server compares in constant time (`packages/auth/src/signup-policy.ts`). An
instance with no token refuses every claim and says which setting is missing,
unless it is a development copy on a `localhost` address; the
claim itself is a single atomic insert, so two claims cannot both win
(`packages/auth/src/bootstrap.ts`). A permission check that throws counts as a
refusal. A configured malware scanner that cannot be reached refuses the upload
rather than keeping it (`packages/module-sdk/src/file-safety.ts:197`).
A webhook or workflow URL must be https unless somebody explicitly allows plain
http.

**Complete mediation.** Every request to a signed-in route passes
`requireSession` (`packages/auth/src/hono.ts:146`), which asks on every request
whether the person is still a member and not suspended, rather than trusting
that the session was revoked. Every business table carries `organizationId`,
and an id named in a request body is checked to belong to the caller's business
before it is stored (`packages/db/src/owned.ts`). A foreign id is refused in
exactly the words an invented one is, so the refusal does not reveal that the
record exists elsewhere.

**Economy of mechanism.** One service, one database, one database client. Jobs
run in PostgreSQL through pg-boss rather than in a second store. The checks
that every module needs live once in the SDK: `mayCall` for outbound URLs,
`rateLimit` and `originAllowed` for public routes, `checkUpload` for files,
`seal` for stored credentials, `csvCell` for exports. A tenth copy of a rule is
a copy that misses a case.

**Open design.** The whole product is public under the AGPLv3, so every claim
on this page can be checked. Nothing depends on an attacker not knowing how it
works: credentials are sealed with AES-256-GCM under a key derived from the
instance's own secret (`packages/module-sdk/src/secrets.ts`), and API keys are
stored only as a SHA-256 hash (`packages/auth/src/api-keys.ts:29`).

**Separation of privilege.** Loading a module and being allowed to use it are
two separate checks in two places, described in
[Architecture](/platform/architecture#the-two-gates-are-not-the-same-gate).
Changing an email address needs the old inbox to confirm before the new one is
written. In the repository, a change to sign-in, permissions, money, the books
or the release pipeline asks the other maintainer for a review
(`.github/CODEOWNERS`). It asks; it doesn't block. See the known gaps.

**Least common mechanism.** Public routes do not share the signed-in session.
Shop customers sign in with a cookie of their own
(`packages/modules/mod-shop/src/customer-accounts.ts:39`), share and portal
pages are opened by a token in the link, and the embed endpoints carry no
session at all, which is why they alone may be framed by another site
(`apps/server/src/index.ts:277`).

**Psychological acceptability.** Passwords need twelve characters and no
composition rules, following NIST SP 800-63B, and the commonest passwords are
refused (`packages/auth/src/index.ts:201`, `packages/auth/src/weak-passwords.ts`).
Accounts are not charged per seat, so nobody has a reason to share a login.
Refusals say what was missing and where to fix it, so people fix the setting
rather than work around it.

## Common weaknesses countered

Each row names the mechanism and the test or guard that fails if it goes away.

| Weakness | How it is countered | What keeps it so |
|---|---|---|
| SQL injection (CWE-89) | Every query is built through Drizzle, which sends values as parameters. The few `sql.raw` calls take constants: table names and operators from fixed lists. | Code review; CodeQL's `security-and-quality` queries (`.github/workflows/codeql.yml`) |
| Cross-site scripting (CWE-79) | React escapes everything it renders. The two `dangerouslySetInnerHTML` uses draw a generated icon set and a QR code the server encoded, never typed text. Server-rendered public pages escape every value (`escapeHtml` in `packages/email/src/templates.ts:15` and `packages/modules/mod-docs/src/theme.ts:66`). Published docs render Markdown with raw HTML off (`packages/modules/mod-docs/src/render.ts:151`). The newsletter archive, the one public page that shows HTML staff wrote, is served under a CSP with no script source at all (`packages/modules/mod-newsletter/src/public.ts:1198`), and in-app previews sit in a sandboxed iframe. Behind all of that, the app shell is served with a content security policy that takes scripts from the instance only and names its one inline script by hash (`shellPolicy`, `apps/server/src/static.ts:30`). | `apps/server/src/static.test.ts`; Biome's `noDangerouslySetInnerHtml` rule (each use carries a written reason); `apps/web/src/lib/icons.test.tsx` refuses icon markup with a script or an outside reference |
| Uploaded content run as the app | Attachments are served as `application/octet-stream`, as a download, under `default-src 'none'` and `nosniff` (`packages/module-sdk/src/attachments.ts:184`) | `packages/module-sdk/src/attachments.test.ts` |
| Clickjacking (CWE-1021) | `X-Frame-Options: DENY` and `frame-ancestors 'none'` on everything except the embed endpoints (`apps/server/src/index.ts:277`) | `apps/server/src/boot.test.ts` |
| Cross-site request forgery (CWE-352) | Better Auth rejects sign-in and account requests from an origin other than the configured base URL, and its session cookie is `HttpOnly` and `SameSite=Lax`. Public form posts check the origin against the business's own allow-list (`originAllowed`, `packages/module-sdk/src/public-endpoints.ts:95`). Every write made with a session cookie is refused unless its `Origin` is the configured base URL, or, when the browser sent no `Origin`, unless `Sec-Fetch-Site` is `same-origin` or `none` (a request with neither header, which no current browser sends for a write, is let through for scripts and tests) (`writeFromElsewhere`, `packages/auth/src/hono.ts:133`). A base URL without a scheme stops the server at boot with a message naming `SENTRELLO_BASE_URL`. An API key is only ever read from the `Authorization` header, which a browser never adds on its own. | `packages/auth/src/origin.test.ts`; `packages/auth/src/write-origin.test.ts`; `scripts/reads-are-not-writes.ts` and its test |
| Server-side request forgery (CWE-918) | `mayCall` resolves every address a name has and refuses the call if any is private, loopback, link-local, carrier-NAT, documentation, reserved or unspecified, in IPv4 and IPv6, including IPv4 carried inside IPv6 (mapped, NAT64, 6to4) and Teredo (`packages/module-sdk/src/outbound.ts`). It is asked again before every send, and senders do not follow redirects. Used by CRM and Links webhooks and workflow HTTP steps. Receipt printers get the opposite rule from the same helpers: every address a printer's name resolves to must be private (`mayPrintTo`, `packages/modules/mod-pos/src/printers.ts`), and a newsletter's own mail server may be public, private or loopback (`mayRelayTo`, used in `packages/modules/mod-newsletter/src/smtp.ts`). Both refuse what `isOffLimits` names: link-local in every form it can be carried in, the cloud metadata addresses outside link-local, and unspecified, multicast and broadcast addresses. Both connect to the address they judged, not to the name, so a second DNS answer cannot send them elsewhere. | `packages/module-sdk/src/outbound.test.ts`; `packages/modules/mod-pos/src/printers.test.ts`; `packages/modules/mod-newsletter/src/index.test.ts` |
| Broken access control (CWE-862, CWE-863, CWE-639) | `requirePermission` on every route; `organizationId` on every business query; ids in bodies checked for ownership | `apps/server/src/module-gates.test.ts` and `packages/modules-test/gates.test.ts` call every registered route as a member without the permission and insist on 403. `apps/server/src/query-scoping.test.ts` reads the SQL each route sends and fails on a read of an org-scoped table that leaves the organization out. `module-tenancy.test.ts` and `foreign-ids.test.ts` plant records in a second business and fail if the first can see or reference them. `packages/modules-test/public-surface.test.ts` fails when a route answers without a session and nobody has written down what authenticates it. |
| Authentication (CWE-287, CWE-307, CWE-521) | Better Auth 1.6 with scrypt password hashing, a twelve-character minimum and a blocklist, TOTP two-factor (`packages/auth/src/index.ts:443`) which a business can require per role, a lockout after repeated failures counted from the sign-in log (`packages/db/src/lockout.ts`), a reset link that expires in an hour and signs everybody else out (`packages/auth/src/index.ts:244`), and an idle timeout the business sets (`packages/auth/src/hono.ts:301`). Password-reset mail is sent after the answer, so the timing does not reveal who has an account. | `packages/auth/src/*.test.ts`, among them `two-factor`, `weak-passwords`, `password-floor`, `reset-ends-sessions` and `reset-timing` |
| Secrets in code (CWE-798) | Nothing ships with a default. The installer generates the database password, the auth secret and the setup token (`deploy/install.sh:365`) into a `.env` the repository ignores. Stored processor and provider credentials are sealed at rest and never returned by any route. | `apps/server/src/secret-leak.test.ts` asks every GET route, as the owner, and fails if a stored credential comes back in plaintext or sealed form |
| CSV formula injection (CWE-1236) | `formulaSafe` prefixes a cell that starts with `=`, `+`, `-`, `@`, tab or carriage return, except plain numbers (`packages/db/src/csv-cell.ts:25`). Every export goes through `csvCell`. | `packages/db/src/csv-cell.test.ts` |
| Unrestricted upload (CWE-434) | Files from public forms are checked as PDFs and refused if they carry JavaScript, launch actions, embedded files or open actions; ClamAV runs too when `CLAMAV_HOST` is set (`packages/module-sdk/src/file-safety.ts`). Attachments are capped at 10 MB (`packages/module-sdk/src/attachments.ts:33`). Images are refused above fifty million pixels before decoding (`packages/module-sdk/src/images.ts:40`) and re-encoded. | Tests beside each file |
| Observable timing (CWE-208) | Tokens, signatures and setup tokens are compared in constant time, through `node:crypto`'s `timingSafeEqual` or the SDK's own (`packages/module-sdk/src/payments/provider.ts:306`). Where a token is looked up among many rows, each row is compared so the time does not say which one matched. | `packages/auth/src/reset-timing.test.ts` and tests beside each comparison |
| Webhook forgery and replay | Stripe signatures are verified over the raw body with a five-minute window, accepting any of the signatures sent during a secret roll (`packages/module-sdk/src/stripe-signature.ts`); PayPal events are verified by PayPal. Each event id is recorded once, under a unique index (`payment_webhook_events` in `packages/db/src/schema.ts`). | Payment tests in `packages/module-sdk/src/payments/` |
| Resource exhaustion (CWE-400) | Every public route declares a body limit, 256 KB unless it says otherwise (`packages/module-sdk/src/public-endpoints.ts:333`); public posts are rate limited per caller (`:209`) and carry a honeypot field (`:343`); every database statement has a timeout, 60 seconds by default (`packages/db/src/client.ts:57`); every outbound call a request waits on has a deadline. | `packages/modules-test/public-body-limits.test.ts`; `apps/server/src/outbound-deadlines.test.ts` fails on any server-side `fetch` without a deadline |
| Spoofed client address | Rate limits and lockouts key on the address our own proxy writes, never a header the caller chooses, unless the operator names trusted proxies (`packages/module-sdk/src/caller.ts:161`) | `apps/server/src/trusted-header.test.ts` fails on any code that reads the header by hand |
| Unbalanced or altered books | `postJournalEntry` throws unless debits equal credits (`packages/db/src/ledger.ts:994`). Changes to accounts and access are written to `security_events`, append-only from the application and HMAC-chained so an edited or removed row shows (`packages/db/src/security-events.ts:707`). | `packages/db/src/ledger.test.ts`; `packages/db/src/audit-chain.test.ts` |
| Sensitive data in caches | HTML and JSON answers are `private, no-store` unless a route says otherwise, which matters most for share and portal links whose token is the whole credential | `apps/server/src/token-pages-cache.test.ts` |
| Vulnerable or tampered components (CWE-1104, CWE-494) | Dependabot weekly for packages and actions (`.github/dependabot.yml`); every action pinned by commit SHA; CodeQL on every pull request and weekly; OpenSSF Scorecard on `main`. Each release image is signed with cosign, carries build provenance, and ships an SPDX SBOM and a signed `checksums.txt` for the installer and CLI (`.github/workflows/release.yml`), which the installer and `sentrello update` check before installing the CLI or the update agent. | `apps/server/src/sbom.test.ts`; `deploy/sentrello.test.sh` and `deploy/install.test.sh`; the Scorecard and CodeQL workflows |

## Rebuild a release yourself

The image is reproducible: the same commit builds the same bytes, wherever it
is built. Every timestamp inside it, the files' own included, is the time of
the commit; the base image is pinned by digest; and file modes are set in the
build rather than copied from whoever cloned the repository. So you don't have
to take our word that `ghcr.io/sentrello/core` was built from the source it
names. Rebuild it and compare digests.

You need Git, Docker with Buildx, and `jq`. Set `VERSION` to the release you
want to check:

```bash
VERSION=2.0.0
git clone --branch "v$VERSION" https://github.com/Sentrello/Sentrello
cd Sentrello
export SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)"
docker buildx create --name rebuild --driver docker-container
docker buildx build --builder rebuild --platform linux/amd64 \
  --file deploy/Dockerfile --build-arg "SENTRELLO_VERSION=$VERSION" \
  --provenance=false --sbom=false \
  --output type=oci,dest=rebuild.tar,rewrite-timestamp=true \
  --metadata-file rebuild.json .
jq -r '."containerimage.digest"' rebuild.json
docker buildx imagetools inspect --raw "ghcr.io/sentrello/core:$VERSION" \
  | jq -r '.manifests[] | select(.platform.architecture == "amd64") | .digest'
```

The last two lines print digests, and they should be the same. For the arm64
image, use `linux/arm64` and `arm64` in place of `linux/amd64` and `amd64`; on
an amd64 machine that needs QEMU and takes a long while.

Clone on Linux or macOS. Git on Windows converts line endings by default, and
a changed file is a different image. Build with a `docker-container` builder,
as above, since that is what the release and our own check use.

`.github/workflows/reproducible-image.yml` builds the image twice on both
architectures, with separate builders, no cache and different file modes, and
fails if the digests differ. It runs on every pull request that touches the
build, and weekly. The release workflow repeats your check against the image
it has just pushed before it tags anything.

## How this is kept true

- **CI on every pull request** (`.github/workflows/ci.yml`): lint, strict
  typecheck, database migrations, more than six thousand tests, the web build,
  and a browser smoke walk. The same gate runs before every commit
  (`scripts/verify.sh`).
- **Guards that enumerate rather than list.** The permission, tenancy,
  public-surface, secret-leak and outbound-deadline tests above ask Hono or the
  source tree what exists, so a route or a call added later is covered the day
  it is written, without anybody adding it to a list.
- **Static analysis.** CodeQL with `security-and-quality` queries, and
  Scorecard, both in `.github/workflows`.
- **Review.** `.github/CODEOWNERS` asks the other maintainer to review
  changes to sign-in and permissions, money and the books, the shop, the
  till, subscriptions, the workflow engine, and the CI and release
  workflows; [GOVERNANCE.md](https://github.com/Sentrello/Sentrello/blob/main/GOVERNANCE.md)
  explains who reviews.
- **Private vulnerability reporting**, through GitHub or by email, as described
  in [SECURITY.md](https://github.com/Sentrello/Sentrello/blob/main/SECURITY.md).

## Known gaps

We would rather list these than have you find them.

- **No change needs a second person's approval to merge.** Review on the
  sensitive paths is requested through CODEOWNERS, not required by the
  branch rules, so either maintainer can merge a change to the ledger or
  the sign-in code without one.
- **No dynamic analysis or fuzzing yet.** The guards above are static or
  example-based. Nothing throws generated input at the running server.
- **One organization per instance is assumed.** The scoping is built and tested
  for several, but a hosted, multi-business deployment has never been run, and
  `packages/auth/src/organization-policy.ts` refuses a second organization.
- **Third-party bundles are fully trusted.** A module in the bundles folder
  (`apps/server/src/optional-modules.ts:186`) runs in the app process with
  access to everything. There is no sandbox and no signature check on bundles.
- **The app's content security policy is strict about scripts and loose about
  styles and pictures.** It allows inline styles and images from any `https`
  address, because the newsletter and documentation previews inherit it and
  have to show an email as it will arrive. Server-rendered pages outside the
  app are not covered by it: one that sets no policy of its own still gets
  only `frame-ancestors 'none'`.
- **Only releases built after the image became reproducible will match.**
  Everything up to and including 2.0.0-rc.2 was built with the build's own
  timestamps, so a rebuild of those comes out different.
- **Only part of an install is checked against the release.** The installer
  and `sentrello update` compare the `sentrello` command and the update agent
  with the release's `checksums.txt`, and refuse either one on a mismatch, a
  missing entry, or a list whose first line names a different release than
  the one being installed (`deploy/sentrello`, `deploy/install.sh`). They
  check that list's signature only when `cosign` is on the host; without it,
  a release whose files and checksums were both replaced would pass, version
  line and all. The image is still
  pulled by tag and the registry trusted, and `install.sh` itself, fetched
  with `curl | bash`, checks nothing about its own copy.
- **Rate limits live in memory.** They are per process, which is right for the
  single container we ship and wrong if somebody runs several.
- **Webhook SSRF checks have a window.** `mayCall` judges every address a
  name resolves to, then `fetch` resolves it again, so DNS rebinding between
  the two is possible. The trade-off is written down in
  `packages/module-sdk/src/outbound.ts`. Printers and mail servers connect to
  the address they judged, so they do not have this window.
