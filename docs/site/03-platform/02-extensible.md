---
title: Extending Sentrello
sidebar_position: 2
description: One module contract for every feature, and the license exception that lets you sell modules of your own.
tags: [platform, modules, sdk]
---

# Extending Sentrello

Sentrello is one deployable service that discovers its feature modules at
startup. One application to run beside its database, and one database to back
up. For a business with no
operations team, that is the right trade.

Every feature implements the same contract. The CRM that ships with every
installation and a module you write yourself next year are the same kind of
object to the host.

```mermaid
flowchart TD
  classDef screen fill:#eef4ff,stroke:#3b6fd4,color:#16305e
  classDef own fill:#eefaf1,stroke:#219653,color:#10442a
  classDef out fill:#f4f0fb,stroke:#6b47c4,color:#31205e
  classDef gate fill:#fdeaea,stroke:#c0392b,color:#6b1a12
  classDef aside fill:#f7f7f8,stroke:#9aa3ad,color:#444c55
  MOD["A module<br/><small>SentrelloModule</small>"]:::screen

  subgraph DEC[" What it declares — about itself "]
    ID["its id"]:::own
    NEED["what it needs<br/><small>the modules it requires</small>"]:::own
    MIG["its migrations"]:::own
  end

  GATE{{"requirements loaded?<br/><small>the host asks before anything else</small>"}}:::gate
  NO["Not loaded<br/><small>nothing below ever happens</small>"]:::aside

  subgraph REG[" What it registers — into somebody's instance "]
    NAV["nav entries"]:::out
    PERM["permissions"]:::out
    ROUTE["API routes"]:::out
    PANEL["a dashboard panel"]:::out
    SEARCH["what the search box finds"]:::out
  end

  MOD --> DEC --> GATE
  GATE -->|"no"| NO
  GATE -->|"yes"| REG

  style DEC fill:#fbfdfc,stroke:#cfe4d8,color:#10442a
  style REG fill:#faf8fe,stroke:#ddd2f2,color:#31205e
```

Read the two columns as two different promises. What a module **declares** is
about itself, and the host uses it to decide whether to load the module at all.
What a module **registers** is everything it adds to somebody's instance — nav,
permissions, a dashboard panel, what the search box finds.

The gate underneath applies to both. A module whose requirements did not load
is not loaded either, so nothing it would have registered exists, and its
screens are never served rather than served and hidden. The POS, for example,
requires the Shop.

## The module contract

```ts
import { defineModule } from "@sentrello/module-sdk";
import {
  activeOrganizationId,
  db,
  eq,
  requirePermission,
  requireSession,
  schema,
} from "@sentrello/module-sdk/server";

export default defineModule({
  id: "crm",
  register(ctx) {
    ctx.registerNav({ id: "crm", label: "Contacts", order: 10 });

    ctx.app.get(
      "/api/contacts",
      requireSession(),
      requirePermission({ crm: ["read"] }),
      async (c) => {
        const orgId = activeOrganizationId(c.get("session"));
        const contacts = await db
          .select()
          .from(schema.contacts)
          .where(eq(schema.contacts.organizationId, orgId));
        return c.json({ contacts });
      },
    );
  },
});
```

Everything comes from the SDK. The contract itself is in
`@sentrello/module-sdk`; what a route needs from the running host — who is
calling, what they may do, the business's tables and the query operators — is
in `@sentrello/module-sdk/server`. Two entry points rather than one because the
second loads the database and the sign-in machinery, and the first is also what
the host's own packages are built on.

Four things are worth reading off that:

- **`id` is what the host loads against.** Another module names it in
  `requires`, and the host starts nothing whose requirement is missing. Add
  `optional: true` and the module stays out of the sidebar until an
  administrator turns it on under **Settings → Modules**.
- **`register` receives the application**, so a module owns its own routes
  instead of asking the host to add them.
- **The route checks its own permissions.** Being loaded says the module is
  there; permission says this account may use it. A request for a module that
  did not load gets a 404, because the feature genuinely is not there. An
  unpermitted one gets a 403.
- **Every query names the business.** `activeOrganizationId` is the
  organization the caller is acting in, and it throws rather than return
  nothing. Every table carries one, and a query that leaves it out reads
  somebody else's records on an instance that holds two.

Beyond routes and navigation, a module can register dashboard widgets, account
sections, summary figures, computed columns, payment webhooks, background jobs,
retention rules and a personal-data reader. That last one is why a subject
access request can answer across every installed module at once. See
[Compliance](/platform/compliance).

## Modules combine

Each module is a whole application rather than a feature, and is built so
another module can consume what it produces. The Shop's sales post into the
same books Accounting reports from. A booking can raise its own invoice. Both
are written against the ledger and the invoicing that Core already has, so
there is nothing to wire up: add the module and the join is already there.

## Write a module of your own

The license carves this out deliberately. The **module linking exception** at
the top of `LICENSE` lets you write a module against `@sentrello/module-sdk`,
load it into Core, and license and sell it on whatever terms you like. Both
entry points above are part of that package, so a module that imports only
from them is inside the exception. Core
stays AGPL, so changes to Core remain copyleft, but the module belongs to
whoever wrote it.

The SDK lives in the same public repository as every module Sentrello ships,
so the contract you build against is the contract they use. There is no
private extension API.

**It is not on a package registry yet.** Today you depend on it from a
checkout. The modules in that repository are the worked examples, and
they import exactly what you would. When it is published, the import in your
module will not change.

### What a module has to be

A directory. Inside it, a `package.json` and a `src/index.ts` whose default
export is a `SentrelloModule`:

```
my-module/
  package.json      # "sentrelloCore": "1.0.0" if it needs a minimum
  src/index.ts      # export default defineModule({ ... })
```

`sentrelloCore` is a plain version number, the oldest Core the module runs on.
Write it as a range (`>=1.0.0`, `^1.0.0`) and the check is skipped.

The host looks for modules in one directory, named by `SENTRELLO_BUNDLES_DIR`
inside the container. On an instance the installer set up, it is already set:
on the server, it's the `bundles` directory in the Sentrello home
(`/opt/sentrello/bundles` unless you chose another home). Copy your module's
directory in there and run `sudo sentrello restart`.

Bring your module's own dependencies with it. The host links the
`@sentrello/*` packages into each bundle when it starts, so those resolve to
the running version, but anything else your module imports has to be in its
own `node_modules`, installed before you copy it across.

Every directory in there is loaded at startup. A bundle that names a Core
version newer than the one running is skipped with that said out loud rather
than half-loaded, and a bundle that throws on import is named on `/healthz`
and on the settings screen — so a module that did not load looks like a module
that did not load, rather than like a missing feature.
