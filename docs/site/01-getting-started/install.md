---
title: Install
sidebar_position: 2
description: Put Sentrello on your own server in about five minutes.
tags: [setup, install]
---

# Install

Sentrello runs in containers on a Linux server you control. One command
installs it.

## What you need

- A Linux server with **2GB of memory** and 20GB of disk. A small cloud
  instance carries a twenty-person business without complaining.
- **Docker** or **Podman**. Either works; the installer detects which you have.
  Docker needs its compose plugin too, and the distribution's `docker.io`
  doesn't include it. On Ubuntu, `sudo apt install -y docker.io docker-compose-v2`.
  On Debian 13, `sudo apt install -y docker.io docker-compose`. Debian 12 only
  packages the old Compose v1, so there, install Docker from Docker's own
  repository, which includes `docker-compose-plugin`.
- A **domain name** pointing at the server, if you want it reachable from
  outside your network.

:::info[Podman is fully supported]
If both are installed, Docker is used by default. To choose Podman instead, set
`SENTRELLO_ENGINE=podman` before running the installer.
:::

### Podman on Rocky Linux, AlmaLinux or RHEL

Podman needs `podman-compose` beside it, and on these systems that comes from
EPEL rather than the base repositories. Turn EPEL on, then install both:

```bash title="on your server"
sudo dnf install -y epel-release && sudo dnf install -y podman podman-compose
```

On RHEL itself `epel-release` isn't in the default repositories; enable EPEL
the way [its documentation](https://docs.fedoraproject.org/en-US/epel/) says.

Podman has no daemon to start containers when the machine boots, so the
installer turns on `podman-restart.service`, which does. Without it Sentrello
would sit stopped after every reboot.

Run the installer as root and Podman runs rootful. Run it as an ordinary user
and it runs rootless, under that user. The installer maps your user into the
container and turns on lingering (`loginctl enable-linger`), so the instance
keeps running after you log out and starts again at boot. It asks for `sudo`
only for what your account can't do itself.

## Install it

```bash title="on your server"
V=2.0.0
curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v$V/install.sh | bash
```

Every release carries its own `install.sh`, and that copy installs the
release it came from, so the version in the address is the one you get.
Naming it means the command you ran today installs the same thing tomorrow.
`releases/latest/download/install.sh` works too, and always gets the newest
release.

Before it pulls or writes anything, the installer checks that the version is
a published release, the same way `sentrello update` does. If it isn't, or
GitHub can't be reached to ask, it stops and tells you which.

The installer asks two things: the domain this instance will answer on, and an
administrator email address. Then it does the rest by itself. Images come
down, the database is sized for the machine it is on, migrations run, and the
whole thing starts.

### Answering ahead of time

Set any of these in front of `bash` and the installer takes it instead of
asking. That's how you install from cloud-init or a script, with nobody there
to answer:

| Variable | What it sets | Left out |
|---|---|---|
| `SENTRELLO_VERSION` | The release to install, such as `2.0.0` | The release the installer came from |
| `SENTRELLO_DOMAIN` | The domain the instance answers on, such as `books.example.com`, without `https://` | Asked. With no terminal, the server's own hostname |
| `SENTRELLO_ADMIN_EMAIL` | The administrator's email address | Asked. With no terminal, the install stops and names this variable |

```bash title="with nobody at the keyboard"
V=2.0.0
curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v$V/install.sh \
  | SENTRELLO_DOMAIN=books.example.com \
    SENTRELLO_ADMIN_EMAIL=you@example.com bash
```

When it finishes it prints a **setup token**. You need that token once, on the
first screen. It proves you are the person who installed this, which is what
stops whoever finds the address before you from claiming the instance.

Putting an instance together without the installer? Set
`SENTRELLO_SETUP_TOKEN` in its environment to a long random value yourself.
Without one, the first screen refuses to create the owner account and tells
you which setting is missing. The only exception is a development copy, run with `bun run dev` or the test
suite, whose `SENTRELLO_BASE_URL` is a `localhost` address. A server started
any other way needs the token, even on `localhost`.

## Put TLS in front of it

Sentrello listens on `127.0.0.1:3000`. It never binds a public port itself, so
something in front of it has to terminate TLS.

```nginx title="/etc/nginx/conf.d/sentrello.conf"
server {
    listen 80;
    server_name example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 520m;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

:::info[Size it for the largest thing you will ever send]
`client_max_body_size` is nginx's ceiling and it refuses the request **before
Sentrello sees it** — so anything over it fails with nginx's own 413, and
nothing in the product can explain why, because nothing in the product was
asked.

520m covers everything: reading an archive back is a file upload and archives
run to 512MB, Storage takes files up to 100MB, and an invoice attachment stops
at 10MB. A ceiling is not an allocation, so a generous one costs you nothing —
and a short one costs you a restore, on the day you are doing a restore.
:::

:::info[And give it time, for the same reason]
`proxy_read_timeout` is how long nginx waits for an answer, and the default is
one minute. A restore, an import or an archive run over a few years of records
takes longer than that, and when nginx gives up the answer is nginx's own 504 —
which cannot say what was happening, because nothing in the product was asked.

Sentrello allows two minutes for an ordinary request and up to four for the few
that read a whole file, so 300s keeps nginx the more patient of the two.
:::

Then issue a certificate:

```bash
sudo certbot --nginx -d example.com
```

certbot adds the `listen 443 ssl` lines and the redirect from http, but it
leaves out two things worth having. In the `server` block it wrote, add:

```nginx
add_header Strict-Transport-Security "max-age=63072000" always;
http2 on;
```

The first tells browsers to come back over https without trying http first.
Sentrello leaves it to the proxy, since only the proxy knows the address is
served over https. `http2 on;` needs nginx 1.25.1 or newer. Ubuntu 24.04 ships
1.24, so there, change `listen 443 ssl;` to `listen 443 ssl http2;` instead.
Then `sudo nginx -t && sudo systemctl reload nginx`.

:::warning[The address has to match]
`SENTRELLO_BASE_URL` must be exactly the address a browser uses. Say it reads
`http://localhost` while everyone reaches `https://example.com`: every sign-in
is refused. Correctly so. That check is what stops another site posting your
login form.
:::

## Managing it afterwards

The installer leaves a `sentrello` command on the server. Run it with `sudo` —
it reads the instance's secrets file, which only root can open.

```bash
sudo sentrello status      # version, which modules loaded
sudo sentrello update      # to the latest release, backing up first
sudo sentrello rollback    # back to the previous version
sudo sentrello backup      # an immediate database dump
sudo sentrello restore <f> # put a dump back
sudo sentrello unlock <e>  # let a locked-out address try again
sudo sentrello reset-password <e> [pw]
sudo sentrello logs        # follow the application log
```

Every module is in the image already. You turn an optional one on from
**Settings → Modules**, so none of these commands is needed to add one.

## Next

- [Configure it](/getting-started/configure) for your business.
- [Check it works](/getting-started/testing) before you rely on it.
