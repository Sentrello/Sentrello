# Roadmap

This is the short version. There are no dates, and nothing here works
until a [release](https://github.com/Sentrello/Sentrello/releases) says it
does. Progress is tracked on the
[Road to 2.0.0](https://github.com/orgs/Sentrello/projects/1) board.

The goal: run a whole small business, from the first contact to the year's
books, on a server you own, with no per-seat fees.

## Out: 2.0.0

The first free and open-source release, [out since 6 December
2026](https://github.com/Sentrello/Sentrello/releases/tag/v2.0.0).

- Every module in one repository, under one license. There's no Pro tier
  and no licence key: you install it and it's yours.
- One image with every module in it, and an installer that asks for a
  domain, not a key.
- Updates checked against this repository's releases, only when you ask.

## Modules, and where they might live

Today every module sits in this one repository. That's deliberate: they share
a database layer, a test suite and a release, and keeping them together is
what let us change all of them at once. But it asks a lot of somebody who
only wants to fix the booking page. Here's the order we'd like to take it in,
with no dates attached.

1. **Done: one repository, with each module easy to work on alone.** Every
   module folder has a short README saying what it does, where its routes,
   tables, jobs and screens are, and the one command that runs just its tests.
   Every module also has a GitHub label, so an issue or a pull request can be
   found by the module it's about.
2. **Next: the module SDK on npm.** We'd publish `@sentrello/module-sdk`
   as a versioned package with its own documentation, so the contract a
   module is written against is something you can read and pin rather than
   something you find by browsing this repository.
3. **Then, one at a time: modules into their own repositories.** A module that
   needs only the SDK can move out, starting with the smallest, with its own
   CI and its own releases. Most modules can't yet. They read the core tables
   directly (contacts, invoices, the ledger), and a module that does that has
   to stay beside the schema it reads until we've untangled it. We'd rather
   move three modules properly than ten badly.

If you'd like to help with step 3, the useful work is the untangling: finding a
place where a module reaches into core tables and giving it a documented
service to call instead.

## Next

What people ask for in [Discussions](https://github.com/Sentrello/Sentrello/discussions)
decides the order. Open an idea there, or vote on one that's already open.
