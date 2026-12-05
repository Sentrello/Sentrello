---
title: Updating
sidebar_position: 1
description: One command, and a way back if you need it.
tags: [operations]
---

# Updating

```bash
sudo sentrello update
```

That takes a backup, pulls the new version, runs the migrations, and
restarts. On a small server it takes a few
minutes.

## What it does, in order

1. **Dumps the database** and refuses to continue if the dump is empty. An
   update that cannot be undone is not one worth starting.
2. **Pulls the image** for the new release.
3. **Starts the new version**, then runs the platform's migrations against it,
   then restarts the app so it picks up the schema it just got.
4. **Waits for the instance to answer**, and says so when it does.
5. **Replaces the `sentrello` command** with the one from the release it just
   installed, so the command and the app it manages match.

A module brings its own tables, and those are built when the app starts rather
than by the updater. Which means they are built twice during an update: once
when the new version comes up in step 3, and again on the restart at the end
of it.

That is worth knowing because of what you may see in between. A module whose
tables need something the platform's own migration has not added yet fails the
first time and succeeds on the restart, and in that window `sentrello logs` says
the module did not load. Seconds, and it clears itself. If it is still saying so
after step 4, it is real.

The order matters if something goes wrong, so it is worth being plain about
it: the new image is running before the migrations do. Migrations are
additive, so the schema itself is never left half-formed — but between `up`
and the end of the migration step, what is serving is the new release against
the old schema. That window is seconds long, and the way out of it is
`sentrello rollback` — which is what the update itself tells you if the
migration step fails, and what the section below is about. Not waiting, and not
the backup: the backup is for the case where you want the *data* back as it
was, which a rollback deliberately does not do.

## How the new command is checked

The `sentrello` command runs as root, so the update doesn't take the new one on
trust. Every release publishes a `checksums.txt` beside its files, signed by
the workflow that built it. The update downloads that list from the same
release and compares the new command's SHA-256 with the entry for
`sentrello`. If `cosign` is installed on your server, it also checks that the
list was signed by Sentrello's release workflow, run from `main` on GitHub.
The same workflow run from any other branch doesn't count.

The list's first line names the release it belongs to, `# sentrello 2.0.0`,
and that line is part of what's signed. The update checks it against the
version it just installed. Without it, an older release's list, genuine and
signed, could be handed over in place of the new one, and an older command
would pass every check. When the update couldn't find out which version it
was installing, because GitHub didn't answer, there's nothing to check the
list against, so the command is left alone.

If anything doesn't line up, you keep the command you already have. That
covers a checksum that doesn't match, a list with no entry for the file, a
list that can't be downloaded, a list for a different version, and a
signature that doesn't check out. The
update itself has finished by then, so it says why the command wasn't
replaced and prints the two lines to replace it by hand, once you've checked
the file yourself.

Without `cosign`, the update says so once and checks the checksums only. That
catches a file damaged or swapped on its way to you. It can't catch a release
whose `checksums.txt` was replaced along with the file, which is what the
signature is for. Install `cosign` from your distribution or from
[its releases](https://github.com/sigstore/cosign/releases) and every update
checks both.

The installer does the same for the command and the update agent. Every 2.0
release carries `checksums.txt`; 1.x releases don't, which is one more reason
an update never goes back to them.

The two release candidates, 2.0.0-rc.1 and 2.0.0-rc.2, came out before the
list named its release, so their lists have no version line. Neither the
update nor the installer will take a command or an update agent from them.
The instance still updates or installs; you replace the command by hand with
the lines the update prints, the same way as coming from 1.x below.

## Checking it worked

```bash
sudo sentrello status
```

The version it reports must be the one you expected. Ask the instance rather
than looking inside the container. An updater that pulled a new image and
started the old one reports success either way, and that is exactly the failure
this catches.

## Going back

```bash
sudo sentrello rollback
```

Back to the previous version. **Your
data is not changed.** A rollback undoes the code, not the records.

If the new version migrated something you need undone as well, restore the
backup the update took:

```bash
sudo sentrello restore backups/sentrello-pre-update-<stamp>.sql.gz
```

:::tip[Exercise it before you need it]
Update, check the version, roll back, check again. Ten minutes once is worth
more than any amount of confidence. A rollback that has never been run is a
plan, not a capability.
:::

A rollback never crosses a major release. On 2.0, `sentrello rollback` and
the button in Settings both refuse to go back to 1.x: it would start without
the modules 2.0 made part of the product, and nothing would tell you why they
had gone. If you really need 1.x again, restore the backup the update took and
reinstall that version.

The job queue keeps its tables in a schema called `pgboss_v12`. The schema it
used before, `pgboss`, stays as it was, so that a rollback to a release from
before the move finds its scheduled jobs where it left them. Nothing removes
`pgboss` on its own. Once every version you might roll back to is one with
`pgboss_v12`, it's safe to drop, with `drop schema pgboss cascade` in `psql`.
Take a backup first, as for any change you make by hand.

## Coming from 1.x

A 1.x instance's own `sentrello` command fetched its updates from an address
that no longer exists, so it can't find 2.0 by itself. Replace the command
first, then update:

```bash
R=https://github.com/Sentrello/Sentrello/releases/download/v2.0.0
cd "$(mktemp -d)"
curl -fsSLO $R/sentrello -O $R/checksums.txt
sha256sum -c --ignore-missing checksums.txt
sudo install -m 755 sentrello /usr/local/bin/sentrello
sudo sentrello update 2.0.0
```

It takes the usual backup, migrates, and comes back with everything you had:
your people, your records and their numbering. Every module is now part of
the product, so the ones you didn't have before are there too.

`sha256sum` has to print `sentrello: OK` before you install it. Anything else,
stop: the file isn't the one the release published. A warning that one line
is improperly formatted is fine. That's the `# sentrello 2.0.0` line at the
top, and it should name the version in `R`.

A few things from 1.x are left behind. None of them does any harm, and this
tidies them up. The licence settings and files go because 2.0 has no licences,
and the update agent is replaced with the current one:

```bash
curl -fsSLO $R/update-agent.sh
sha256sum -c --ignore-missing checksums.txt
sudo install -m 755 update-agent.sh /opt/sentrello/update-agent.sh
cd /opt/sentrello
sudo sed -i '/^SENTRELLO_LICENSE_/d' secrets/.env
sudo rm -f data/license_token.jwt bundles/.sentrello-fetched
sudo sentrello restart
```

If you had Pro, its modules were downloaded into `bundles/`. They're built in
now, and the old copies only add a warning to the log on each start. Remove
them by name, and never with `bundles/*`, because a module of your own may
live there too:

```bash
cd /opt/sentrello/bundles
sudo rm -rf pro-core pro-accounting pro-projects scheduling shop pos documents \
  newsletter docs seo subscriptions links
sudo sentrello restart
```

If your instance lives somewhere other than `/opt/sentrello`, run these from
its directory instead.

## Updating from the application

**Settings → Updates** offers the same thing from a screen, for people who
would rather not open a terminal. Same code path.

## If an update fails

**Go back, rather than waiting it out.**

```bash
sudo sentrello rollback
```

The rollback target is recorded before the new version is started, and the
database dump from step 1 is on disk, so both halves of the way back exist
before anything you are running has changed. Use them.

The reason to go back rather than retry in place: the new image is already
running by the time migrations run, so a failed migration leaves the new
release serving against a schema it does not expect. That is not a version
quietly carrying on — it is a version that will behave oddly until it is
either migrated or replaced. `sentrello rollback` puts the previous one back.

Then read `sentrello logs`, fix what it names, and run the update again.
Updates are safe to repeat.

One thing in those logs is not a failure: a module reported as not loading
*during* the update, for the reason in step 3. Trust what the update says when it
finishes over the log as it scrolls past. It asks the instance which of its
modules are actually running, and names any that are not — so a
module that sorted itself out on the restart is not mentioned, and one that did
not is.
