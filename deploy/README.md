# Deploy

Everything that puts Sentrello on a server lives here: the installer, the
`sentrello` command it leaves behind, the agent that lets you update from
Settings, and the image they all run.

| File                   | What it is                                                                   |
| ---------------------- | ---------------------------------------------------------------------------- |
| `install.sh`           | The installer. Attached to every release.                                    |
| `sentrello`            | The management command: status, update, rollback, backup, restore, logs.     |
| `update-agent.sh`      | Runs `sentrello update` on the host when you press Update in Settings.       |
| `Dockerfile`           | The image, `ghcr.io/sentrello/core`. Every module is in it.                  |
| `docker-entrypoint.sh` | Links the platform's packages into any module you add to `bundles/`.         |
| `build-image.sh`       | Builds that image, for one machine or for both architectures.                |
| `*.test.sh`            | Tests for the three scripts. They fake the container engine and the network. |

## Installing

```bash
V=2.0.0-rc.4
curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v$V/install.sh | SENTRELLO_VERSION=$V bash
```

You'll be asked for a domain and an administrator email. That's all it needs.
There's no key to enter and nothing to buy: every module is in the image.

Wrote a module of your own? Copy its directory into `bundles/` in the
instance's home (`/opt/sentrello/bundles` by default) and run
`sudo sentrello restart`. The platform loads it at startup.

### With nobody at the keyboard

Cloud-init, Ansible, a CI job. The prompts read from `/dev/tty` so that
`curl | bash` works at all, which means an unattended run has to give its
answers up front:

```bash
V=2.0.0-rc.4
curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v$V/install.sh \
  | SENTRELLO_UNATTENDED=1 SENTRELLO_VERSION=$V \
    SENTRELLO_DOMAIN=books.example.com \
    SENTRELLO_ADMIN_EMAIL=you@example.com \
    bash
```

Leave out the email and the installer stops and tells you which variable it
wanted. Leave out the domain and it uses the machine's own hostname, which is
rarely the address your browser will use.

A few more you can set, on either kind of run:

- `SENTRELLO_HOME` puts the instance somewhere other than `/opt/sentrello`.
- `SENTRELLO_VERSION` pins a release instead of taking the latest.
- `SENTRELLO_HTTP_PORT` binds something other than `127.0.0.1:3000`.
- `SENTRELLO_ENGINE=podman` picks Podman on a machine that has Docker too.

## Building the image

From the root of the repository:

```bash
docker build -f deploy/Dockerfile -t ghcr.io/sentrello/core:dev .
```

For a release, `deploy/build-image.sh <version>` checks the checkout is at that
tag, stamps the version into the image and reads it back out. Add `--push` to
build amd64 and arm64 and push both.

## What a release carries

The installer and the command fetch from GitHub releases, so every release
needs these attached, under exactly these names:

- `install.sh`
- `sentrello`
- `update-agent.sh`

The installer takes `sentrello` and `update-agent.sh` from the same release as
the image it pulls, and `sentrello update` refreshes itself from the release it
just installed.

## Tests

```bash
bash deploy/install.test.sh
```

And the same for the other three. `bun test` runs all four, through
`deploy/shell-tests.test.ts`, so CI and the pre-commit gate do too.
