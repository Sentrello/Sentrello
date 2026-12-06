---
title: Platform
sidebar_position: 0
description: What Sentrello is built on, what it sends, and what you are allowed to do with it.
---

# Platform

Questions about Sentrello itself rather than about any one module. What
license it carries, how to extend it, what the API is built on, what leaves
your server, and what it hands you toward a compliance framework.

## What a request passes through

The whole of it is drawn on one page: **[Architecture](/platform/architecture)**.
Read that diagram top to bottom, because that is the order a request meets
things.

Two of those rows are the ones people get wrong, and they are next to each
other on purpose. The loader decides at startup which modules run on this
instance, and a module that did not load has no routes at all. Then
`requirePermission()` asks whether the person making the request may do this
particular thing. **They are separate checks in separate places**, and passing
one says nothing about the other: an instance running every module still
refuses a member of staff who tries to open the ledger.

Underneath both, `postJournalEntry()` throws unless the two sides of the entry
agree. There is no code path that writes an unbalanced one — which is why every
report in the product can be read off the ledger rather than assembled beside
it.

| Page | What it answers |
|---|---|
| [Open source](/platform/open-source) | What the AGPLv3 lets you do, including with a module of your own |
| [Extending Sentrello](/platform/extensible) | The module contract, and writing a module of your own |
| [The API](/platform/api) | The stack, how routes are guarded, and where the reference stands |
| [Security](/platform/security) | Where data lives, what an instance sends, and to whom |
| [Compliance](/platform/compliance) | What self-hosting puts in your hands, framework by framework |
| [Architecture](/platform/architecture) | What a request passes through, and which layers can say no |
| [Assurance case](/platform/assurance-case) | Why the security requirements hold: threats, trust boundaries, and the code behind each claim |
