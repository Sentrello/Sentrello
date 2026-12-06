#!/usr/bin/env bash
# Sentrello installer, attached to every release on GitHub.
#
#   curl -fsSL https://github.com/Sentrello/Sentrello/releases/download/v<version>/install.sh | bash
#
# Installs a self-hosted Sentrello instance: checks the container engine, asks
# for a domain and an administrator, generates secrets, pulls the image (which
# carries every module), runs migrations, and starts the stack.

# The environment files sourced below are this instance's own, written here.
# shellcheck disable=SC1090
set -euo pipefail

SENTRELLO_HOME="${SENTRELLO_HOME:-/opt/sentrello}"
# The systemd unit names, which have to differ when a machine holds two instances.
#
# They were fixed strings — `sentrello-backup.timer`, `sentrello-update.path` —
# with `WorkingDirectory` and `SENTRELLO_HOME` baked into the body. Installing a
# second instance beside the first therefore *overwrote* them: both timers pointed
# at the newcomer, and the instance that was there first silently stopped being
# backed up and stopped taking updates. The documentation offers exactly that
# arrangement — "a machine can hold more than one, a demo beside a production
# instance is the case that needs it" — so this is a supported setup in which the
# older instance loses its backups without a word.
#
# The default home keeps the plain names, because that is what every existing
# install already has and what the published documentation tells people to look
# for. Any other home gets its own suffix, taken from the directory.
UNIT_SUFFIX=""
if [ "$SENTRELLO_HOME" != "/opt/sentrello" ]; then
  # The directory's name, without repeating ours: `/opt/sentrello-demo`
  # gives `sentrello-backup-demo`, not `sentrello-backup-sentrello-demo`, which
  # is what somebody reads in `systemctl list-timers` at two in the morning.
  UNIT_SUFFIX="-$(basename "$SENTRELLO_HOME" \
    | sed 's/^sentrello-//' \
    | tr -c 'a-zA-Z0-9_-' '-' | sed 's/-*$//')"
fi
BACKUP_UNIT="sentrello-backup${UNIT_SUFFIX}"
# Where the units are written. /etc/systemd/system everywhere except a test,
# which points it at a temporary directory so the five units it writes can be
# *read back and checked* rather than grepped for out of this file. The nightly
# backup unit named a path that does not exist on any ordinary install for three
# days, and five source-level assertions all passed while it did.
UPDATE_UNIT="sentrello-update${UNIT_SUFFIX}"
UPDATE_AGENT_UNIT="sentrello-update-agent${UNIT_SUFFIX}"
UNIT_DIR="${SENTRELLO_UNIT_DIR:-/etc/systemd/system}"
# Where releases are published. The same repository the app's own update check
# asks (packages/modules-free/settings/src/updates.ts), so the installer, the
# `sentrello` command and the Settings screen never disagree about what is newest.
RELEASES="${SENTRELLO_RELEASES_URL:-https://github.com/Sentrello/Sentrello/releases}"
RELEASES_API="${SENTRELLO_RELEASES_API:-https://api.github.com/repos/Sentrello/Sentrello/releases/latest}"
CORE_IMAGE="${SENTRELLO_CORE_IMAGE:-ghcr.io/sentrello/core}"
# The release this copy was published in. The release workflow writes it into
# the install.sh it attaches, so the installer from vX installs vX, release
# candidates included, which GitHub's "latest" never points at. Empty here in
# the repository, where the latest release is asked for below instead.
RELEASE_VERSION=""
# `SENTRELLO_VERSION=2.0.0 curl … | bash` still pins whatever this copy says.
VERSION="${SENTRELLO_VERSION:-$RELEASE_VERSION}"
# This installer's own address, for the messages that say to run it again.
if [ -n "$RELEASE_VERSION" ]; then
  INSTALLER_URL="${RELEASES}/download/v${RELEASE_VERSION}/install.sh"
else
  INSTALLER_URL="${RELEASES}/latest/download/install.sh"
fi
# The loopback port the app binds. Override when something else already has 3000.
HTTP_PORT="${SENTRELLO_HTTP_PORT:-3000}"
# The database this instance owns. Overridable because a machine can hold more
# than one — a demo beside a production instance is the case that needs it, and
# the demo's reset script refuses to run unless the name says "demo", which is
# the guard that stops a reset emptying the wrong database.
DB_NAME="${SENTRELLO_DB_NAME:-sentrello}"

# To stderr, and that matters more than it looks.
#
# Half the questions below are answered inside a command substitution —
# `ADMIN_EMAIL="${SENTRELLO_ADMIN_EMAIL:-$(ask 'Administrator email' …)}"` — and
# a `die` in there used to write its reason *into the variable* rather than to
# the screen. With `set -e` the assignment then ended the script, so an
# unattended install missing one answer printed six lines about the engine and
# stopped: no instance, no error, nothing to act on. Somebody provisioning a
# server from cloud-init got exactly that.
red()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }
bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die()  { red "error: $*"; exit 1; }

# --- preflight ---------------------------------------------------------------
bold "Sentrello installer"

# A host with both installed gets Docker, because it is looked for first.
# SENTRELLO_ENGINE=podman says otherwise, which is the only way somebody who
# runs Podman on purpose can have it on a machine that also has Docker.
if [ "${SENTRELLO_ENGINE:-}" = "podman" ] && ! command -v podman >/dev/null 2>&1; then
  die "SENTRELLO_ENGINE=podman was asked for, and podman is not installed"
fi

if [ "${SENTRELLO_ENGINE:-}" != "podman" ] && command -v docker >/dev/null 2>&1; then
  ENGINE=docker
  docker compose version >/dev/null 2>&1 || die "Docker needs its compose plugin. On Ubuntu: sudo apt install -y docker-compose-v2. On Debian 13: sudo apt install -y docker-compose. Elsewhere, install docker-compose-plugin from Docker's own repository."
  COMPOSE="docker compose"
elif command -v podman >/dev/null 2>&1; then
  ENGINE=podman
  # Podman has two ways to run a compose file and ships with neither
  # guaranteed. `podman compose` is a shim that looks for a provider on the
  # host; `podman-compose` is a separate program. Try the shim first, because
  # a host that has it configured has already chosen, then fall back.
  #
  # The old check demanded `podman-compose` and died. Podman stopped bundling
  # it, so the official image and most current installs fail preflight — and
  # the message named what was missing without saying how to get it, which is
  # a dead end on somebody's own server.
  if podman compose version >/dev/null 2>&1; then
    COMPOSE="podman compose"
    # `podman compose` is a shim. It hands the file to a compose provider —
    # usually Docker's own docker-compose — which does not speak to Podman
    # directly: it opens a Docker API socket. Podman serves one, from a
    # systemd unit that is installed and not started.
    #
    # So a clean rootless Podman host gets all the way through preflight, the
    # pull and the config, and dies on `up` with
    #
    #   failed to connect to the docker API at unix:///run/user/1000/podman/
    #   podman.sock; check if the path is correct and if the daemon is running
    #
    # which names Docker and a daemon on a machine that deliberately has
    # neither. Nothing in it suggests the one command that fixes it.
    if [ "$(id -u)" -ne 0 ] && ! systemctl --user is-active --quiet podman.socket 2>/dev/null; then
      info "starting the Podman API socket…"
      systemctl --user enable --now podman.socket 2>/dev/null \
        || die "could not start podman.socket. Start it yourself with:
    systemctl --user enable --now podman.socket"
    fi
  elif command -v podman-compose >/dev/null 2>&1; then
    COMPOSE="podman-compose"
  else
    # Rocky, Alma and RHEL carry podman-compose only in EPEL, so a bare
    # `dnf install podman-compose` there answers "No match for argument" and
    # the person is no further on. Fedora has it in its own repositories.
    OS_RELEASE="${SENTRELLO_OS_RELEASE:-/etc/os-release}"
    if grep -Eqs '^(ID|ID_LIKE)="?([a-z]+ )*rhel\b' "$OS_RELEASE"; then
      die "Podman needs a compose provider. On this system podman-compose
    comes from EPEL, so turn that on first:
    sudo dnf install -y epel-release && sudo dnf install -y podman-compose
    (On RHEL itself, enable EPEL as https://docs.fedoraproject.org/en-US/epel/ says.)"
    fi
    die "Podman needs a compose provider. Install one with:
    dnf install podman-compose      (Fedora)
    apt install podman-compose      (Debian, Ubuntu)
    pip3 install podman-compose     (anywhere with Python)"
  fi

  # A rootless user's containers, the socket above and their whole systemd
  # manager are torn down when their last session ends — unless lingering is
  # on, whichever compose runs them. Install
  # over ssh without this and everything runs perfectly until you log out,
  # then the instance is gone, with `restart: unless-stopped` having done
  # nothing because there is no manager left to restart anything. It does
  # not come back at boot either.
  if [ "$(id -u)" -ne 0 ] && ! loginctl show-user "$(id -un)" 2>/dev/null | grep -q '^Linger=yes'; then
    info "enabling lingering so the instance survives logout…"
    loginctl enable-linger "$(id -un)" 2>/dev/null ||
      sudo loginctl enable-linger "$(id -un)" 2>/dev/null ||
      die "could not enable lingering. Without it this instance stops when
    you log out. Enable it with:
    sudo loginctl enable-linger $(id -un)"
  fi

  # Podman has no daemon, so nothing honours `restart: unless-stopped` when
  # the machine boots. That is podman-restart.service's job, and it ships
  # disabled: on a real Rocky install both containers sat `Exited (0)` after
  # a reboot until it was turned on. Root gets the system unit; a rootless
  # install gets the one in the user's own manager, which lingering above
  # starts at boot.
  PODMAN_SYSTEMCTL=systemctl
  [ "$(id -u)" -eq 0 ] || PODMAN_SYSTEMCTL="systemctl --user"
  if ! $PODMAN_SYSTEMCTL is-enabled --quiet podman-restart.service 2>/dev/null; then
    if ! $PODMAN_SYSTEMCTL cat podman-restart.service >/dev/null 2>&1; then
      red "this Podman has no podman-restart.service, so Sentrello will not start by itself after a reboot."
      info "After each reboot, start it with: cd $SENTRELLO_HOME && $COMPOSE up -d"
    elif $PODMAN_SYSTEMCTL enable podman-restart.service >/dev/null 2>&1; then
      info "enabled podman-restart.service, so the instance starts again after a reboot"
    else
      red "could not enable podman-restart.service, so Sentrello will not start by itself after a reboot."
      info "Turn it on with: $PODMAN_SYSTEMCTL enable podman-restart.service"
    fi
  fi
else
  die "install Docker or Podman first: https://docs.docker.com/engine/install/"
fi
info "container engine: $ENGINE"

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "unsupported architecture: $ARCH (amd64 and arm64 only)" ;;
esac
info "architecture: $ARCH"

# --- which version -----------------------------------------------------------
#
# Asked of the latest release rather than following `:latest`, so a fresh
# install and an updated one are the same thing.
#
# `latest` is whatever was pushed last, which during a release window is not
# the release that was published — two people installing an hour apart got
# different software, and neither could be told which. It also broke the one
# command whose job is undoing a bad update: `update` records the version it is
# replacing, so on an instance installed at `latest` the first rollback went
# "back" to `latest`, pulled the image it had just moved to, and reported
# success.
#
# `|| true` and an `if`: `-f` makes curl exit non-zero on an HTTP error and
# `set -e` would end the script there, turning "GitHub is busy" into "the
# installer died". A machine that cannot ask stays on the release it already
# runs, or, on a first install, stops and says why.
#
# The tag is `v2.0.0`; the version is `2.0.0`, and only digits and dots count.
# GitHub's JSON has a space after each colon, so the pattern allows one.
latest_release() {
  curl -fsS --max-time 10 -H 'accept: application/vnd.github+json' "$RELEASES_API" 2>/dev/null \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([0-9][0-9.]*\)".*/\1/p' \
    | head -1 || true
}
if [ -z "$VERSION" ]; then
  VERSION="$(latest_release)"
  if [ -n "$VERSION" ]; then
    info "release: $VERSION"
  else
    # An instance that already has a version stays on it. Overwriting a pinned
    # release with `latest` because GitHub happened to be
    # unreachable during a re-run takes away the one thing rollback needs: a
    # version number to go back to.
    PINNED="$(grep '^SENTRELLO_VERSION=' "$SENTRELLO_HOME/.env" 2>/dev/null | cut -d= -f2- || true)"
    #
    # A first install has nothing to stay on. It used to follow `:latest`,
    # which has no release to check, so it stops and says why instead.
    if [ -n "${PINNED:-}" ] && [ "$PINNED" != "latest" ]; then
      VERSION="$PINNED"
      info "release: could not ask GitHub for the latest release; staying on ${VERSION}"
    else
      die "could not ask GitHub which release is newest, so nothing was installed. Try again later, or name the release: SENTRELLO_VERSION=<version>"
    fi
  fi
fi

# Who may sign a release's checksums.txt: the release workflow in this
# repository, run from main, through GitHub's OIDC issuer. `cosign sign-blob`
# in .github/workflows/release.yml makes the bundle this is checked against.
# The exact identity, not a pattern: the same workflow run from any other
# branch, which anyone who can push one could do, must not pass.
RELEASE_SIGNER='https://github.com/Sentrello/Sentrello/.github/workflows/release.yml@refs/heads/main'
RELEASE_ISSUER='https://token.actions.githubusercontent.com'

# The same checks `sentrello update` makes; this script runs on its own
# under `curl | bash`, so it can't borrow them from there. Keep the two
# copies the same.
#
# Download $1 to $2. Returns 1 when GitHub answered that there is no such
# file, and 2 when it couldn't be asked: no route out, a timeout, or GitHub
# answering with an error of its own. The two used to read the same, so a
# blocked network was reported as a release that doesn't exist.
fetch_release_file() {
  local code
  code="$(curl -fsSL --max-time 30 -o "$2" -w '%{http_code}' "$1" 2>/dev/null)" && return 0
  case "$code" in
    404|410) return 1 ;;
    *) return 2 ;;
  esac
}

# Fetch checksums.txt from the release at $1 (a `…/download/vX` URL) into the
# directory $2, check its signature when cosign is on this host, and check that
# it is the list for version $3. Says why and returns 1 when it can't be
# trusted, and returns 2, saying nothing, when GitHub couldn't be reached to
# ask; the caller says that, since only it knows what was left undone.
#
# The version is the list's first line, `# sentrello X`, written before it is
# signed. Without it an older release's list, genuine and signed, could be
# served in place of the one asked for, and its files would pass: a downgrade
# nothing noticed. A list with no such line, which is every release up to
# 2.0.0-rc.2, is refused, and so is a download with no version to hold it to.
#
# Without cosign the checksums are still compared, which catches a file
# damaged or swapped on its way here but not a release whose checksums.txt
# was replaced too; that is said once, so nobody takes it for more than it is.
fetch_release_sums() {
  local base="$1" dir="$2" want="$3" says got=0
  case "$want" in
    [0-9]*) ;;
    *) red "no release version was found to check ${base}/checksums.txt against"; return 1 ;;
  esac
  fetch_release_file "${base}/checksums.txt" "$dir/checksums.txt" || got=$?
  case "$got" in
    1) red "${base} has no checksums.txt, so nothing from that release can be checked"; return 1 ;;
    2) return 2 ;;
  esac
  if command -v cosign >/dev/null 2>&1; then
    got=0
    fetch_release_file "${base}/checksums.txt.sigstore.json" "$dir/checksums.txt.sigstore.json" || got=$?
    [ "$got" != 2 ] || return 2
    if [ "$got" != 0 ] \
       || ! cosign verify-blob "$dir/checksums.txt" \
              --bundle "$dir/checksums.txt.sigstore.json" \
              --certificate-identity "$RELEASE_SIGNER" \
              --certificate-oidc-issuer "$RELEASE_ISSUER" >/dev/null 2>&1; then
      red "checksums.txt from ${base} is not signed by Sentrello's release workflow"
      return 1
    fi
  else
    info "cosign is not installed, so downloads are checked against the release's checksums.txt but its signature is not"
  fi
  says="$(head -1 "$dir/checksums.txt" | sed -n 's/^# sentrello \([^ ]*\)$/\1/p')"
  if [ -z "$says" ]; then
    red "checksums.txt from ${base} doesn't say which release it belongs to, so it can't be checked against ${want}"
    return 1
  fi
  if [ "$says" != "$want" ]; then
    red "checksums.txt from ${base} belongs to ${says}, not ${want}"
    return 1
  fi
}

# Whether the file $1 is the one the release's checksums.txt (in $3) lists as
# $2. The name has to match exactly, and a release that does not list it is
# refused rather than trusted. The `# sentrello X` line is skipped: its second
# word is a file name too.
matches_release_sum() {
  local file="$1" name="$2" dir="$3" want got
  want="$(awk -v n="$name" '/^#/ { next } $2 == n || $2 == "*" n { print $1; exit }' "$dir/checksums.txt")"
  if [ -z "$want" ]; then
    red "the release's checksums.txt has no entry for ${name}, so it can't be checked"
    return 1
  fi
  got="$(sha256sum "$file" 2>/dev/null | cut -d' ' -f1)"
  if [ "$got" != "$want" ]; then
    red "${name} does not match the release's checksums.txt"
    return 1
  fi
}

# --- is it a release ----------------------------------------------------------
#
# Before anything is pulled or written, the same check `sentrello update`
# makes. A tag can have a signed image and no release: 2.0.0-rc.3 is one, and
# installing it pulled and ran it, skipped the command and the update agent
# because their files had nothing to be checked against, and then said to
# manage it with a command that was never installed.
#
# Fetched once, here, and used again for both files further down.
ASSETS="${RELEASES}/download/v${VERSION}"
SUMS_DIR="$(mktemp -d)"
trap 'rm -rf "$SUMS_DIR"' EXIT
GOT=0
fetch_release_sums "$ASSETS" "$SUMS_DIR" "$VERSION" || GOT=$?
case "$GOT" in
  0) ;;
  2) die "could not reach GitHub to check the ${VERSION} release, so nothing was installed. Try again later." ;;
  *) die "${VERSION} has no release that can be checked, so nothing was installed. Releases are listed at ${RELEASES}" ;;
esac

# SELinux hosts need :Z on every bind mount or the containers get silent
# permission errors.
MOUNT_SUFFIX=""
if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" = "Enforcing" ]; then
  MOUNT_SUFFIX=":Z"
  info "SELinux is enforcing — volumes will be labelled"
fi

# Rootless Podman does not number users the way Docker does.
#
# The app runs as the user who installed it, so that it can write ./data and
# ./bundles. Under Docker "uid 1000 in the container" is uid 1000 on the host
# and that is the end of it. Rootless Podman puts the container in a user
# namespace where the *host* user is root, and container uid 1000 is some
# unrelated subordinate uid — so the app runs as a user that owns none of its
# own directories, and the only sign is an error at boot:
#
#   error: bun is unable to write files: AccessDenied
#
# Which reads like a permissions mistake on the host, where the permissions are
# in fact correct. keep-id maps the installing user to the same uid inside, so
# `user:` below means what it says on both engines.
USERNS=""
if [ "$ENGINE" = podman ] && [ "$(id -u)" -ne 0 ]; then
  USERNS='    userns_mode: "keep-id"'
  info "rootless Podman — mapping your user into the container"
fi

# --- what the database should be told about this machine ----------------------
#
# Postgres ships defaults chosen to start anywhere, not to suit the box it
# lands on. Two of them are actively wrong on a small server: `shared_buffers`
# is 128MB whatever the machine has, and `effective_cache_size` claims 4GB —
# on a 2GB VPS that tells the planner it has three times the memory that
# exists, and it chooses plans accordingly.
#
# These are sized from the host rather than guessed, and deliberately modest:
# an instance is one business, the working set is small, and a database that
# takes memory the application needs is a slower instance, not a faster one.
#
# `|| true` is not decoration. `free` is not on every host — a minimal image, a
# container base, anything without procps — and `pipefail` carries its 127 out
# of the pipeline, where `set -e` ended the install on the assignment. No
# error, no output, nothing after "architecture:". The fallback two lines below
# was written to handle exactly this and never got the chance to run.
TOTAL_MB="$(free -m 2>/dev/null | awk '/^Mem:/ {print $2}' || true)"
[ -n "${TOTAL_MB:-}" ] || TOTAL_MB=2048
PG_SHARED_MB=$(( TOTAL_MB / 4 ))
[ "$PG_SHARED_MB" -lt 128 ] && PG_SHARED_MB=128
[ "$PG_SHARED_MB" -gt 2048 ] && PG_SHARED_MB=2048
PG_CACHE_MB=$(( TOTAL_MB / 2 ))
[ "$PG_CACHE_MB" -lt 256 ] && PG_CACHE_MB=256
# One application with a pool of ten, plus a migration and a backup that may
# run at the same time. A hundred idle backends on a small box is memory the
# instance would rather have.
PG_MAX_CONNECTIONS=40
info "database sized for ${TOTAL_MB}MB of memory"

# Root is only needed to create the install directory. Someone installing under
# their own home, or into a directory already prepared for them, should not be
# asked for a password they may not have.
if [ "$(id -u)" -eq 0 ] || mkdir -p "$SENTRELLO_HOME" 2>/dev/null; then
  SUDO=
else
  SUDO=sudo
fi
# bundles/ is where a module written outside Sentrello goes: copy its
# directory in and run `sentrello restart`.
${SUDO:-} mkdir -p "$SENTRELLO_HOME"/{secrets,data,bundles}
${SUDO:-} chown -R "$(id -u):$(id -g)" "$SENTRELLO_HOME"
chmod 700 "$SENTRELLO_HOME/secrets"

# Room for the images and somewhere for the database to grow. Without this the
# first sign of a full disk is the engine giving up several minutes into a
# pull, on a machine that now has neither an install nor the space to retry.
FREE_MB="$(df -Pm "$SENTRELLO_HOME" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
if [ -n "${FREE_MB:-}" ] && [ "$FREE_MB" -lt 2048 ] 2>/dev/null; then
  die "only ${FREE_MB}MB free where $SENTRELLO_HOME lives. Sentrello needs about
    2GB for the images, and room after that for your data. Free some space, or
    install somewhere larger:
      curl -fsSL ${INSTALLER_URL} | SENTRELLO_HOME=/srv/sentrello bash"
fi

ENV_FILE="$SENTRELLO_HOME/secrets/.env"
COMPOSE_ENV="$SENTRELLO_HOME/.env"

# Set a variable in one of the two env files, replacing it when it is already
# there. Both files are read by something else — one by the app, one by compose
# — so a re-run has to edit them rather than rewrite them, or it would throw
# away what `sentrello update` records in the second one.
put_var() {
  local file="$1" name="$2" value="$3"
  if [ -f "$file" ] && grep -q "^${name}=" "$file"; then
    sed -i.bak "s|^${name}=.*|${name}=${value}|" "$file" && rm -f "${file}.bak"
  else
    printf '%s=%s\n' "$name" "$value" >> "$file"
  fi
}

# What this instance already answers to. A second run is a repair far more
# often than a change of mind, so every answer it already has becomes the
# default for the question — press Enter and nothing moves.
existing() {
  [ -f "$ENV_FILE" ] || return 0
  grep "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true
}

# --- collect settings --------------------------------------------------------
# Reading from /dev/tty so this still works under `curl | bash`, where stdin is
# the script itself.
# Whether there is anybody at the keyboard.
#
# An unattended install — cloud-init, Ansible, a CI check of the update path —
# has no terminal, and the prompts below read from /dev/tty directly so that
# `curl | bash` works at all. Without this the script dies on the first
# question with "No such device or address", which says nothing useful about
# what it wanted.
unattended() {
  [ -n "${SENTRELLO_UNATTENDED:-}" ] && return 0
  # Whether the terminal can be *opened*, not whether the device node exists.
  #
  # In a container, under cron, and inside docker-in-docker, /dev/tty is
  # present and opening it fails with ENXIO — so testing for the file said
  # "there is a terminal here" and the installer went on to prompt into a pipe
  # and die on three lines of bash noise. Somebody provisioning a server from a
  # script saw that instead of an install.
  ! { : > /dev/tty; } 2>/dev/null
}

ask() {
  local prompt="$1" default="${2:-}" answer
  if unattended; then
    [ -n "$default" ] || die "$prompt: needed, and there is no terminal to ask on (set the matching SENTRELLO_ variable)"
    echo "$default"
    return
  fi
  if [ -n "$default" ]; then
    printf '%s [%s]: ' "$prompt" "$default" > /dev/tty
  else
    printf '%s: ' "$prompt" > /dev/tty
  fi
  read -r answer < /dev/tty || true
  echo "${answer:-$default}"
}

# Taken back out of the URL the app was given, because that is where it lives.
# Without this a second run answered the domain question with `hostname -f` —
# the machine's own name, not the one in the browser — and every sign-in after
# it failed the origin check, correctly, on an instance nobody had changed.
DEFAULT_DOMAIN="$(existing SENTRELLO_BASE_URL)"
DEFAULT_DOMAIN="${DEFAULT_DOMAIN#https://}"
DEFAULT_DOMAIN="${DEFAULT_DOMAIN#http://}"
[ -n "$DEFAULT_DOMAIN" ] || DEFAULT_DOMAIN="$(hostname -f 2>/dev/null || hostname)"
DOMAIN="${SENTRELLO_DOMAIN:-$(ask 'Domain for this instance' "$DEFAULT_DOMAIN")}"

ADMIN_EMAIL="${SENTRELLO_ADMIN_EMAIL:-$(ask 'Administrator email' "$(existing SENTRELLO_ADMIN_EMAIL)")}"
[ -n "$ADMIN_EMAIL" ] || die "an administrator email is required"

# --- secrets -----------------------------------------------------------------
if [ ! -f "$ENV_FILE" ]; then
  DB_PASSWORD="$(openssl rand -hex 24)"
  AUTH_SECRET="$(openssl rand -hex 32)"
  # Whoever claims a fresh instance becomes its owner, and between starting it
  # and creating that account it is reachable by anyone who knows the address.
  # The token closes that window: claiming requires access to this machine.
  SETUP_TOKEN="$(openssl rand -hex 16)"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Generated by the Sentrello installer on $(date -u +%Y-%m-%dT%H:%M:%SZ)
DATABASE_URL=postgresql://sentrello:${DB_PASSWORD}@postgres:5432/${DB_NAME}
POSTGRES_PASSWORD=${DB_PASSWORD}
BETTER_AUTH_SECRET=${AUTH_SECRET}
SENTRELLO_BASE_URL=https://${DOMAIN}
SENTRELLO_INSTANCE_ID=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || openssl rand -hex 16)
SENTRELLO_ADMIN_EMAIL=${ADMIN_EMAIL}
SENTRELLO_SETUP_TOKEN=${SETUP_TOKEN}
PORT=3000
EOF
  chmod 600 "$ENV_FILE"
  info "generated $ENV_FILE"
else
  # A second run keeps the secrets and takes the answers.
  #
  # This file was written once and never again, so a corrected domain or a
  # changed administrator given to a re-run was dropped on the floor, with
  # nothing anywhere saying why.
  put_var "$ENV_FILE" SENTRELLO_BASE_URL "https://${DOMAIN}"
  put_var "$ENV_FILE" SENTRELLO_ADMIN_EMAIL "$ADMIN_EMAIL"
  chmod 600 "$ENV_FILE"
  info "kept the secrets already in $ENV_FILE"
fi

# Compose reads ./.env by itself. Keeping the database password here as well
# means `docker compose ps` works without sourcing anything first — otherwise it
# warns and would happily start Postgres with a blank password.
#
# Rewritten on every run, one variable at a time rather than wholesale, because
# `sentrello update` also writes here and its record of the previous version is
# the only way back from a bad one.
#
# It used to be written once and skipped ever after, which broke the re-run
# that fixes things: the installer pulled the release it had just been told
# about, wrote a compose file naming `${SENTRELLO_VERSION}`, and then started
# whatever version this file still said — reporting success either way. Same
# for a corrected port.
umask 077
[ -f "$COMPOSE_ENV" ] || : > "$COMPOSE_ENV"
chmod 600 "$COMPOSE_ENV"
put_var "$COMPOSE_ENV" POSTGRES_PASSWORD "$(grep '^POSTGRES_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)"
put_var "$COMPOSE_ENV" HTTP_PORT "${HTTP_PORT}"
# The running version lives here rather than being written into the compose
# file, so `sentrello update` has something it can actually change. Baked into
# compose, the tag was frozen at install time and update could never move it —
# it pulled a newer image and then started the old one.
put_var "$COMPOSE_ENV" CORE_IMAGE "${CORE_IMAGE}"
put_var "$COMPOSE_ENV" SENTRELLO_VERSION "${VERSION}"
# Which engine this instance was installed with, so every command after this
# one uses the same. A host with both installed picks Docker by default, so on
# a Podman instance the management command would look for containers with the
# wrong tool and find none of them.
put_var "$COMPOSE_ENV" SENTRELLO_ENGINE "${ENGINE}"

# --- compose -----------------------------------------------------------------
cat > "$SENTRELLO_HOME/docker-compose.yml" <<EOF
services:
  postgres:
    # Fully qualified, because Podman does not assume Docker Hub.
    #
    # Docker expands \`postgres:17\` to \`docker.io/library/postgres:17\` on its
    # own. Podman asks which registry you meant, and with short-name mode
    # enforcing and no terminal to ask — which is every install run through a
    # pipe — it gives up: "short-name resolution enforced but cannot prompt
    # without a TTY". The database never starts and the app then fails on a
    # dependency that is not there.
    image: docker.io/library/postgres:17
    restart: unless-stopped
    # Sized for this machine at install time rather than left at the defaults,
    # which assume a server three times this one. random_page_cost and
    # effective_io_concurrency say the disk is an SSD, which every host this
    # runs on has been for a decade — the defaults still describe a spinning
    # platter and make the planner avoid index scans it should prefer.
    command:
      - postgres
      - -c
      - shared_buffers=${PG_SHARED_MB}MB
      - -c
      - effective_cache_size=${PG_CACHE_MB}MB
      - -c
      - max_connections=${PG_MAX_CONNECTIONS}
      - -c
      - maintenance_work_mem=128MB
      - -c
      - random_page_cost=1.1
      - -c
      - effective_io_concurrency=200
      - -c
      - wal_compression=on
      #
      # Everything below is here so that somebody can find out what went
      # wrong on an instance nobody can log into.
      #
      # This product is self-hosted: the customer is the operator, there is
      # no support engineer with a shell, and a database that records
      # nothing about its own behaviour can only be asked "is it up". A
      # 2026-09-27 audit found an instance with no slow-query log, no lock
      # log, no statement statistics and no I/O timing — so the honest
      # answer to "why was it slow yesterday" was that nobody could ever
      # know.
      #
      # \`pg_stat_statements\` is the one that matters. It costs a few
      # megabytes of shared memory and answers the only question worth
      # asking first: which statement is taking the time. It needs a
      # restart to load, which is why it is set here at install rather
      # than turned on later by somebody in a hurry.
      - -c
      - shared_preload_libraries=pg_stat_statements
      - -c
      - pg_stat_statements.track=all
      # Without this, \`EXPLAIN (ANALYZE, BUFFERS)\` and the statement
      # statistics can say how many blocks were read but not whether they
      # came from memory or from the disk — which is the difference between
      # a query that needs an index and one that needs more cache.
      - -c
      - track_io_timing=on
      # An ORM writes long SQL. The default keeps only the first kilobyte of
      # a running statement, which for a generated query is gone before the
      # FROM clause — so \`pg_stat_activity\` shows a column list and no hint
      # of which table is being read. 32kB is a few hundred kilobytes of
      # memory across every backend this instance allows, and the difference
      # between a readable incident and a guess.
      - -c
      - track_activity_query_size=32768
      # A second is the line between "a screen is slow" and "something is
      # wrong". Below it, nothing is logged and the log stays readable.
      - -c
      - log_min_duration_statement=1000
      # A lock wait leaves no trace otherwise. This records the ones that
      # last longer than \`deadlock_timeout\`, which is the class that shows
      # up as "the page just hung".
      - -c
      - log_lock_waits=on
      # Autovacuum's default lets a table accumulate 20% dead rows before it
      # is touched. On a business's largest tables — clicks, activity, the
      # ledger — that is a great deal of bloat and a table scan that reads
      # mostly nothing. A fifth of that is still infrequent enough not to
      # matter on a small box, and keeps the tables honest.
      - -c
      - autovacuum_vacuum_scale_factor=0.05
      - -c
      - autovacuum_analyze_scale_factor=0.05
    environment:
      POSTGRES_USER: sentrello
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
      POSTGRES_DB: ${DB_NAME}
    volumes:
      - sentrello_pgdata:/var/lib/postgresql/data${MOUNT_SUFFIX}
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U sentrello -d ${DB_NAME}"]
      interval: 10s
      timeout: 5s
      retries: 10

  app:
    image: \${CORE_IMAGE}:\${SENTRELLO_VERSION}
    restart: unless-stopped
${USERNS}
    depends_on:
      postgres:
        condition: service_healthy
    env_file: [./secrets/.env]
    user: "$(id -u):$(id -g)"
    environment:
      SENTRELLO_BUNDLES_DIR: /bundles
    volumes:
      - ./data:/data${MOUNT_SUFFIX}
      # modules you add yourself; the entrypoint links them to the platform
      - ./bundles:/bundles${MOUNT_SUFFIX}
    ports:
      - "127.0.0.1:${HTTP_PORT}:3000"
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "5" }

volumes:
  sentrello_pgdata:
EOF

# --- start -------------------------------------------------------------------
cd "$SENTRELLO_HOME"
info "pulling the core image…"
$ENGINE pull "${CORE_IMAGE}:${VERSION}" >/dev/null || die "could not pull ${CORE_IMAGE}:${VERSION}"

info "starting…"
set -a; . "$ENV_FILE"; set +a
# A failure here used to end the script on `set -e` with nothing but the
# engine's own error — a raw "address already in use" from the userland proxy,
# a hint that postgres was left running and the app container merely
# `Created`, and no word on what to do. Tearing the partial stack down and
# naming the likely cause (something already on this port) turns a stuck,
# half-started machine into a retry with one env var.
if ! $COMPOSE up -d; then
  $COMPOSE down >/dev/null 2>&1 || true
  die "could not start the stack — see the error above.
    A common cause: something else on this machine is already using port
    ${HTTP_PORT}. Free it, or install on a different port:
      curl -fsSL ${INSTALLER_URL} | SENTRELLO_HTTP_PORT=3001 bash"
fi

info "waiting for the database…"
for _ in $(seq 1 30); do
  $COMPOSE exec -T postgres pg_isready -U sentrello </dev/null >/dev/null 2>&1 && break
  sleep 2
done

# The statistics view, once the library above is loaded.
#
# `shared_preload_libraries` loads the code; `CREATE EXTENSION` is what
# makes `pg_stat_statements` a thing you can select from. Best-effort on
# purpose: it needs a superuser, which the account in this compose file is
# and an account on somebody's managed Postgres may not be. A missing view
# costs an instance its slow-statement report; a failed install costs it
# everything, so this one is allowed to fail quietly and say so.
if $COMPOSE exec -T postgres psql -U sentrello -d "${DB_NAME}" \
     -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" \
     </dev/null >/dev/null 2>&1; then
  info "statement statistics on"
else
  info "statement statistics unavailable — pg_stat_statements needs a superuser"
fi

info "waiting for the app…"
for _ in $(seq 1 30); do
  $COMPOSE exec -T app true </dev/null >/dev/null 2>&1 && break
  sleep 2
done

info "running migrations…"
# Captured to a file, not just piped to the terminal, so the check below reads
# what this exec actually said instead of `docker compose logs app` — the
# app's own boot log, written by a container racing this one to connect to
# the same database. When the app had not yet logged its own failed attempt
# at the moment this checked, the grep against it came back empty and a
# leftover-volume install fell through to the generic "migrations failed"
# with none of the guidance below. This has no race: it is the exact output
# of the exec that just failed.
MIGRATE_LOG="$(mktemp)"
if ! $COMPOSE exec -T app bun run /srv/Sentrello/packages/db/src/migrate.ts </dev/null 2>&1 | tee "$MIGRATE_LOG"; then
  # The likeliest cause by far, and the one whose own error says nothing about
  # itself: a database volume left behind by an earlier install. Removing
  # /opt/sentrello does not remove it — the volume belongs to the engine, not
  # the directory — so a reinstall generates a fresh password and then meets a
  # data directory that still has the old one. Postgres answers "password
  # authentication failed for user sentrello", which reads like a bug in the
  # installer rather than a leftover from the last one.
  if grep -q "password authentication failed" "$MIGRATE_LOG"; then
    rm -f "$MIGRATE_LOG"
    red "error: migrations failed — the database refused the password"
    info ""
    info "There is almost certainly a database volume from an earlier install."
    info "It survives \`rm -rf $SENTRELLO_HOME\`, because it belongs to the"
    info "container engine rather than that directory."
    info ""
    info "If you do not need what is in it:"
    info "  cd $SENTRELLO_HOME && $COMPOSE down -v"
    info "  then run this installer again"
    info ""
    info "If you do need it, keep the old secrets/.env instead of a new one —"
    info "the password in it is the one that database still expects."
    exit 1
  fi
  rm -f "$MIGRATE_LOG"
  # Not a bare "migrations failed". By this point the containers are started
  # and the app has no schema to work against, so the machine is in a state the
  # customer will otherwise have to work out from the outside.
  red "error: migrations failed — the database schema was not created"
  info ""
  info "The containers are started and the app has nothing to work against, so"
  info "the instance is not usable yet. Nothing has been lost."
  # Not `sentrello logs`: the command is installed further down, so it isn't
  # on this machine yet.
  info "See what it said with:  cd $SENTRELLO_HOME && $COMPOSE logs app"
  info "Then run this installer again."
  exit 1
fi
rm -f "$MIGRATE_LOG"

# The app booted before the schema above existed, and each module builds its
# own tables at boot. Some of those reach into the core tables migrate.ts has
# only just made, so a first install had three modules fail on a database that
# was fine a second later. Started again, every module builds on what is there.
info "starting the app on the new schema…"
$COMPOSE restart app </dev/null >/dev/null

# --- management CLI -----------------------------------------------------------
# From the same release as the image, so the command and the app it manages
# were built together, checked against the checksums.txt fetched above.

# A fixed name in a world-writable directory, fetched by root: any local
# account could have put a symlink there first and had this write through it.
CLI_TMP="$(mktemp)"
CLI_GOT=
curl -fsSL --max-time 30 -o "$CLI_TMP" "${ASSETS}/sentrello" && CLI_GOT=1
if [ -n "$CLI_GOT" ] && matches_release_sum "$CLI_TMP" sentrello "$SUMS_DIR"; then
  # /usr/local/bin needs root even when the install directory did not, so this
  # decides for itself rather than reusing $SUDO. The instance is already
  # running by now: failing to place a convenience command must not fail the
  # install, so say where it went instead.
  CLI_SUDO=
  [ -w /usr/local/bin ] || [ "$(id -u)" -eq 0 ] || CLI_SUDO=sudo
  if ${CLI_SUDO:-} install -m 755 "$CLI_TMP" /usr/local/bin/sentrello 2>/dev/null; then
    # Where it actually went, because the nightly backup unit has to exec it.
    CLI_PATH=/usr/local/bin/sentrello
    info "installed the sentrello command"
    # And somewhere sudo will look.
    #
    # Every one of these commands needs root — the secrets file is 600
    # root:root — and Rocky's sudo carries
    # `secure_path = /sbin:/bin:/usr/sbin:/usr/bin`, which leaves out
    # /usr/local/bin. So on the distribution our own installation page names,
    # `sudo sentrello status` answered "command not found" while
    # /usr/local/bin/sentrello sat there, and the documentation's every example
    # looked broken. A link in /usr/sbin, which is where a command that only
    # works as root belongs anyway, and only when sudo cannot see the original.
    if ! grep -hs '^[[:space:]]*Defaults.*secure_path' /etc/sudoers /etc/sudoers.d/* 2>/dev/null |
         grep -q '/usr/local/bin'; then
      if ${CLI_SUDO:-} ln -sfn /usr/local/bin/sentrello /usr/sbin/sentrello 2>/dev/null; then
        info "and linked it into /usr/sbin, which is where this sudo looks"
      fi
    fi
  else
    install -m 755 "$CLI_TMP" "$SENTRELLO_HOME/sentrello"
    CLI_PATH="$SENTRELLO_HOME/sentrello"
    info "the sentrello command is at $SENTRELLO_HOME/sentrello"
    info "put it on your PATH with: sudo install -m 755 $SENTRELLO_HOME/sentrello /usr/local/bin/"
  fi
else
  # Said, because the last line of this script tells people to manage the
  # instance with a command that in this case is not on the machine.
  if [ -n "$CLI_GOT" ]; then
    red "the sentrello command from ${ASSETS} could not be checked, so it was not installed"
  else
    red "could not download the sentrello command from ${ASSETS}"
  fi
  info "the instance itself is fine. Until you can fetch it, manage it with:"
  info "  cd $SENTRELLO_HOME && $COMPOSE ps | logs app | restart"
fi
rm -f "$CLI_TMP"

# How to name the command from here on: only where it actually is, so nothing
# below tells somebody to run a command this install did not put there.
case "${CLI_PATH:-}" in
  /usr/local/bin/sentrello) CLI_CMD=sentrello ;;
  *) CLI_CMD="${CLI_PATH:-}" ;;
esac

# --- one-click updates --------------------------------------------------------
# Lets the owner update from the Settings screen instead of finding the server.
# Optional on purpose: without it the app says to run `sentrello update` by
# hand, which still works. Nothing here is worth failing an install over.
AGENT_TMP="$(mktemp)"
AGENT_GOT=
command -v systemctl >/dev/null 2>&1 \
  && curl -fsSL --max-time 30 -o "$AGENT_TMP" "${ASSETS}/update-agent.sh" \
  && AGENT_GOT=1
if [ -n "$AGENT_GOT" ] \
   && matches_release_sum "$AGENT_TMP" update-agent.sh "$SUMS_DIR"; then

  AGENT_SUDO=
  [ "$(id -u)" -eq 0 ] || AGENT_SUDO=sudo

  install -m 755 "$AGENT_TMP" "$SENTRELLO_HOME/update-agent.sh"

  # Generated rather than shipped, because the units name the install directory
  # and it is not always /opt/sentrello.
  if ${AGENT_SUDO:-} tee "$UNIT_DIR/${UPDATE_UNIT}.path" >/dev/null <<EOF
[Unit]
Description=Watch for an update or rollback requested from Sentrello Settings

[Path]
# The app writes one of these; systemd starts the service the moment it appears.
PathExists=${SENTRELLO_HOME}/data/update-requested
PathExists=${SENTRELLO_HOME}/data/rollback-requested

[Install]
WantedBy=multi-user.target
EOF
  then
    ${AGENT_SUDO:-} tee "$UNIT_DIR/${UPDATE_UNIT}.service" >/dev/null <<EOF
[Unit]
Description=Update or roll back Sentrello because the Settings screen asked
After=docker.service

[Service]
Type=oneshot
User=root
Environment=SENTRELLO_HOME=${SENTRELLO_HOME}
WorkingDirectory=${SENTRELLO_HOME}
ExecStart=${SENTRELLO_HOME}/update-agent.sh
# Pulling an image, migrating and restarting is minutes on a small VPS.
TimeoutStartSec=1800
EOF

    # The marker the Settings screen checks before offering a button. Removed
    # when this unit stops, so disabling the agent stops the app promising an
    # update that nothing will pick up.
    ${AGENT_SUDO:-} tee "$UNIT_DIR/${UPDATE_AGENT_UNIT}.service" >/dev/null <<EOF
[Unit]
Description=Tell Sentrello that one-click updates work on this host
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=SENTRELLO_HOME=${SENTRELLO_HOME}
ExecStart=${SENTRELLO_HOME}/update-agent.sh --mark
ExecStop=/bin/rm -f ${SENTRELLO_HOME}/data/update-agent

[Install]
WantedBy=multi-user.target
EOF

    # --- a backup that happens without anybody remembering ------------------
    #
    # Until 2026-09-27 nothing on a customer's machine ever took one. The CLI
    # has had `sentrello backup` since the beginning and `update` and
    # `rollback` each take one before they touch anything — so the honest
    # description of the recovery point was not "last night", it was "the
    # last time you ran an update", which for a business that never updates
    # is never. This product holds somebody's books.
    #
    # `$CLI_PATH`, not `$SENTRELLO_HOME/sentrello`.
    #
    # The command is installed into /usr/local/bin on every ordinary install,
    # and only copied into the instance directory when that could not be
    # written. So the unit named a file that does not exist, and **every
    # nightly backup on every normal install failed** with 203/EXEC — while
    # this installer's own last lines promised "a backup will be taken every
    # night, and fourteen kept". Found on 30 September by running the published
    # installer and reading `systemctl status`; the test below had always passed, because a fake install cannot write /usr/local/bin and so
    # only ever exercised the branch where the path was right.
    #
    # Daily rather than hourly because the whole database is dumped each
    # time, and a small business's is small. `RandomizedDelaySec` so ten
    # thousand instances do not all wake at once if they ever share a host
    # or a backing store. `Persistent` so a machine that was off overnight
    # takes one when it comes back rather than skipping the day.
    ${AGENT_SUDO:-} tee "$UNIT_DIR/${BACKUP_UNIT}.service" >/dev/null <<EOF
[Unit]
Description=Take a backup of the Sentrello database
After=docker.service

[Service]
Type=oneshot
User=root
WorkingDirectory=${SENTRELLO_HOME}
ExecStart=${CLI_PATH:-/usr/local/bin/sentrello} backup scheduled
# A dump of a small business's database is seconds. Half an hour is the
# point at which something is wrong rather than slow.
TimeoutStartSec=1800
EOF

    ${AGENT_SUDO:-} tee "$UNIT_DIR/${BACKUP_UNIT}.timer" >/dev/null <<EOF
[Unit]
Description=Back Sentrello up every night

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF

    ${AGENT_SUDO:-} systemctl daemon-reload
    if ${AGENT_SUDO:-} systemctl enable --now ${UPDATE_UNIT}.path ${UPDATE_AGENT_UNIT}.service >/dev/null 2>&1; then
      info "one-click updates enabled (Settings → Updates)"
    else
      red "could not enable the update agent — update with: ${CLI_CMD:-sentrello} update"
    fi
    if ${AGENT_SUDO:-} systemctl enable --now ${BACKUP_UNIT}.timer >/dev/null 2>&1; then
      # And run it once, now, rather than promising a thing nobody has tried.
      #
      # The unit named a command that does not exist on any ordinary install
      # for three days — `$SENTRELLO_HOME/sentrello`, when the command goes to
      # /usr/local/bin — so every nightly backup failed with 203/EXEC while
      # this line said one would be taken. Nobody would have known until they
      # needed a backup: the failure is a line in the host's journal, on a
      # machine whose owner has no IT department.
      #
      # A fresh database dumps in about a second, and the run leaves
      # `data/backup-status.json` behind, so the dashboard's Backups line reads
      # "ok" from the first morning instead of "None reported" — which is the
      # other thing that made this invisible.
      if ${AGENT_SUDO:-} systemctl start ${BACKUP_UNIT}.service >/dev/null 2>&1; then
        info "a backup will be taken every night, and fourteen kept"
        info "(one has been taken now, so you can see where they land)"
      else
        red "the nightly backup is scheduled but its first run failed."
        info "  systemctl status ${BACKUP_UNIT}.service   # says why"
        info "  ${CLI_PATH:-sentrello} backup             # takes one by hand"
      fi
    else
      red "could not schedule backups — take them with: ${CLI_CMD:-sentrello} backup"
    fi
  else
    red "could not install the update agent — update with: ${CLI_CMD:-sentrello} update"
  fi
elif [ -n "$AGENT_GOT" ]; then
  # The nightly backup is set up beside the agent, so it is missing too.
  red "the update agent from ${ASSETS} could not be checked, so it was not installed"
  info "update with: ${CLI_CMD:-sentrello} update, and take backups with: ${CLI_CMD:-sentrello} backup"
fi
rm -f "$AGENT_TMP"

# --- done --------------------------------------------------------------------
echo
info "verifying…"
# `|| true`, because `pipefail` carries a failing psql out of this pipeline and
# `set -e` would end the install on the assignment — with no message at all,
# instead of the one on the next line that was written for exactly this.
TABLES="$($COMPOSE exec -T postgres psql -U sentrello -d "$DB_NAME" -tAc \
  "select count(*) from information_schema.tables where table_schema='public'" </dev/null 2>/dev/null | tr -d '[:space:]' || true)"
[ "${TABLES:-0}" -gt 0 ] 2>/dev/null || die "the database has no tables — migrations did not run"

ACTUAL=""
for _ in $(seq 1 15); do
  ACTUAL="$(curl -s --max-time 5 "http://127.0.0.1:${HTTP_PORT}/healthz" || true)"
  echo "$ACTUAL" | grep -q '"status":"ok"' && break
  sleep 2
done
echo "$ACTUAL" | grep -q '"status":"ok"' \
  || die "the app is not healthy on 127.0.0.1:${HTTP_PORT} — check: $COMPOSE logs app"
REPORTED="$(echo "$ACTUAL" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
# Healthy is not the same as whole: a module that couldn't build its tables is
# left out and the rest run, so /healthz says ok. Say which, here, rather than
# leave someone to find a missing screen.
FAILED_MODULES="$(echo "$ACTUAL" | sed -n 's/.*"modules_failed":\[\([^]]*\)\].*/\1/p' | tr -d '"')"
if [ -n "$FAILED_MODULES" ]; then
  red "These modules did not load: ${FAILED_MODULES}"
  if [ -n "$CLI_CMD" ]; then
    info "Everything else is running. See why with: sudo $CLI_CMD logs app"
  else
    info "Everything else is running. See why with: cd $SENTRELLO_HOME && $COMPOSE logs app"
  fi
fi

bold "Sentrello is running."
info "version:   ${REPORTED:-$VERSION}"
info "url:       https://${DOMAIN}  (point your reverse proxy at 127.0.0.1:${HTTP_PORT})"
info "directory: $SENTRELLO_HOME"
echo
info "Next: put TLS in front of it, then open the URL and create the owner account."
# Printed once, here, because it is needed once — and read back from the file
# on a re-run, where the block above is skipped and SETUP_TOKEN is unset.
TOKEN_TO_SHOW="${SETUP_TOKEN:-$(grep '^SENTRELLO_SETUP_TOKEN=' "$ENV_FILE" | cut -d= -f2-)}"
if [ -n "$TOKEN_TO_SHOW" ]; then
  echo
  bold "  Setup token: ${TOKEN_TO_SHOW}"
  info "  The first screen asks for this. It proves you are the one who"
  info "  installed it, so nobody who finds the address first can claim it."
  info "  It is in ${ENV_FILE} if you need it again."
fi
if [ -n "$CLI_CMD" ]; then
  info "Manage it with: sudo $CLI_CMD status | update | backup | logs"
else
  info "Manage it with: cd $SENTRELLO_HOME && $COMPOSE ps | logs app | restart"
fi
