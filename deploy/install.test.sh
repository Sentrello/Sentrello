#!/usr/bin/env bash
# Tests for install.sh, against a throwaway directory and fakes for the
# container engine, curl and the two commands that would otherwise put files on
# the machine running this.
#
#   bash deploy/install.test.sh
#
# This file exists because the installer did not have one. It is the first
# thing anybody ever runs, it runs as root on a machine we cannot see, and the
# cases that matter are the ones nobody performs by hand: the second run, the
# run that failed half way through the first, the run with no network.
set -uo pipefail

INSTALL="$(cd "$(dirname "$0")" && pwd)/install.sh"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', wanted '$3')"; fi; }
contains() {
  case "$2" in
    *"$3"*) ok "$1" ;;
    *) bad "$1 (got '$2')" ;;
  esac
}

# As root the installer legitimately writes systemd units into /etc and puts a
# command in /usr/local/bin. Faking sudo is what keeps this suite off the
# machine it runs on, and root does not need sudo.
if [ "$(id -u)" -eq 0 ]; then
  echo "  install.sh tests skipped: they must not run as root"
  exit 0
fi

echo "install.sh"

setup() {
  # Every knob back to its default. These are set with the `VAR=x out="$(...)"`
  # idiom, which leaves them set for the rest of the file, so a test that asked
  # for a failed migration used to hand one to the next three as well.
  RELEASE="0.9.0"; HEALTH=""; NO_CLI=""; FAIL_MIGRATE=""; GONE=""

  HOME_DIR="$(mktemp -d)"
  BIN="$HOME_DIR/bin"
  mkdir -p "$BIN"
  PULLED="$HOME_DIR/pulled"; : > "$PULLED"
  URLS="$HOME_DIR/urls"; : > "$URLS"
  INSTALLED="$HOME_DIR/installed"; : > "$INSTALLED"

  # The engine. Says yes to everything, records what it was asked to pull, and
  # answers the two things the installer reads rather than ignores: the table
  # count that proves migrations ran, and whichever exec it is running.
  cat > "$BIN/docker" <<EOF
#!/bin/sh
case "\$1" in
  pull) echo "\$2" >> "$PULLED"; exit 0 ;;
esac
for a in "\$@"; do
  case "\$a" in
    *information_schema.tables*) echo "42"; exit 0 ;;
    *migrate.ts) [ -n "\${FAIL_MIGRATE:-}" ] && { echo "\${FAIL_MIGRATE}"; exit 1; }; exit 0 ;;
  esac
done
exit 0
EOF

  # curl: the latest-release question, the health check, and the two files
  # downloaded from the release. Every URL asked for is written down. Asked
  # for its \`-w '%{http_code}'\`, it says what a real one would: 404 for a
  # release that isn't there (\$GONE=404), 000 for a host it can't reach
  # (\$GONE=down), 502 for GitHub having a bad minute (\$GONE=busy).
  cat > "$BIN/curl" <<EOF
#!/bin/sh
out=""; prev=""; url=""; w=""
for a in "\$@"; do
  [ "\$prev" = "-o" ] && out="\$a"
  [ "\$prev" = "-w" ] && w=1
  case "\$a" in http*|https*) url="\$a" ;; esac
  prev="\$a"
done
echo "\$url" >> "$URLS"
case "\$url:\${GONE:-}" in
  */download/*:404)  [ -n "\$w" ] && printf 404; exit 22 ;;
  */download/*:busy) [ -n "\$w" ] && printf 502; exit 22 ;;
  */download/*:down) [ -n "\$w" ] && printf 000; exit 7 ;;
esac
case "\$url" in
  *healthz*)
    printf '%s' "\${HEALTH:-{\"status\":\"ok\",\"version\":\"9.9.9\"}}"
    exit 0 ;;
  *api.github.com*)
    [ -z "\${RELEASE:-}" ] && exit 22
    # Pretty-printed, as GitHub answers: a space after every colon.
    printf '{\n  "tag_name": "v%s",\n  "name": "v%s"\n}\n' "\${RELEASE}" "\${RELEASE}"
    exit 0 ;;
  */checksums.txt.sigstore.json)
    [ -n "\$out" ] && echo '{}' > "\$out"
    exit 0 ;;
  # The release's checksums: right by default, and wrong, short of an entry,
  # for another release or naming none when \$SUMS says so. The first line
  # names the release the URL asked for, as release.yml writes it.
  */checksums.txt)
    sum="\$(printf '#!/bin/sh\nexit 0\n' | sha256sum | cut -d' ' -f1)"
    [ "\${SUMS:-}" = bad ] && sum=0000000000000000000000000000000000000000000000000000000000000000
    ver="\$(printf '%s' "\$url" | sed -n 's|.*/download/v\([^/]*\)/checksums.txt\$|\1|p')"
    [ "\${SUMS:-}" = other ] && ver=0.8.0
    {
      [ "\${SUMS:-}" = unnamed ] || printf '# sentrello %s\n' "\$ver"
      [ "\${SUMS:-}" = missing ] || printf '%s  sentrello\n%s  update-agent.sh\n' "\$sum" "\$sum"
      printf '%s  install.sh\n' "\$sum"
    } > "\$out"
    exit 0 ;;
  */download/*)
    [ -n "\${NO_CLI:-}" ] && exit 22
    [ -n "\$out" ] && printf '#!/bin/sh\nexit 0\n' > "\$out"
    exit 0 ;;
esac
exit 0
EOF

  # install(1) puts things in /usr/local/bin, which on a developer's machine is
  # writable. Record instead.
  cat > "$BIN/install" <<EOF
#!/bin/sh
eval "last=\\\${\$#}"
echo "\$last" >> "$INSTALLED"
exit 0
EOF

  # Refuses, the way it does for a user who is not in sudoers. That is enough
  # to keep the systemd units off this machine.
  # Not every host has procps. `free` missing took the whole install with it:
  # `pipefail` carried its 127 out of the pipeline, `set -e` ended the script
  # on the assignment, and the customer saw nothing after "architecture:".
  printf '#!/bin/sh\nexit 127\n' > "$BIN/free"
  printf '#!/bin/sh\nexit 1\n' > "$BIN/sudo"
  # The update-agent download is gated on systemctl; fake it so non-systemd
  # hosts exercise the same release-download assertions as Linux.
  printf '#!/bin/sh\nexit 0\n' > "$BIN/systemctl"
  printf '#!/bin/sh\nexit 0\n' > "$BIN/sleep"
  # cosign: records what it was asked and says yes.
  printf '#!/bin/sh\necho "$*" >> "%s"\n' "$HOME_DIR/cosigned" > "$BIN/cosign"
  SUMS=""
  chmod +x "$BIN"/*
}

run_install() {
  ( SENTRELLO_HOME="$HOME_DIR/opt" \
    SENTRELLO_UNATTENDED=1 \
    PATH="$BIN:$PATH" \
    RELEASE="${RELEASE-0.9.0}" HEALTH="${HEALTH:-}" NO_CLI="${NO_CLI:-}" \
    FAIL_MIGRATE="${FAIL_MIGRATE:-}" SUMS="${SUMS:-}" GONE="${GONE:-}" \
    env "$@" bash "$INSTALL" 2>&1 )
}

env_of()  { grep "^$2=" "$HOME_DIR/opt/secrets/.env" 2>/dev/null | cut -d= -f2-; }
dotenv()  { grep "^$2=" "$HOME_DIR/opt/.env" 2>/dev/null | cut -d= -f2-; }

# --- a plain install ---------------------------------------------------------
setup
out="$(run_install SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
contains "an install finishes"           "$out" "Sentrello is running."
check    "and pins the latest release"    "$(dotenv . SENTRELLO_VERSION)" "0.9.0"
contains "and pulls that release"         "$(cat "$PULLED")" "ghcr.io/sentrello/core:0.9.0"
contains "the command comes from the same release" "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.9.0/sentrello"
contains "and so does the update agent"   "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.9.0/update-agent.sh"
contains "it asks GitHub which release is latest" "$(cat "$URLS")" \
  "api.github.com/repos/Sentrello/Sentrello/releases/latest"
check    "and records the engine"         "$(dotenv . SENTRELLO_ENGINE)" "docker"
check    "and the secrets file is 600"    "$(ls -l "$HOME_DIR/opt/secrets/.env" | cut -c2-10)" "rw-------"
check    "and so is compose's own .env"   "$(ls -l "$HOME_DIR/opt/.env" | cut -c2-10)" "rw-------"
contains "and it prints the setup token"  "$out" "Setup token:"
# Named where this host let it go: on PATH in /usr/local/bin, or by its full
# path in the instance directory when that could not be written.
if grep -q '^/usr/local/bin/sentrello$' "$INSTALLED"; then
  contains "and to manage it with the command it installed" "$out" "Manage it with: sudo sentrello status"
else
  contains "and to manage it with the command it installed" "$out" "Manage it with: sudo $HOME_DIR/opt/sentrello status"
fi
# `free` is not on this host. The fallback was written for that and never ran.
contains "a host without free(1) still installs" "$out" "database sized for"
# The folder for modules somebody writes themselves: made, and mounted.
check    "the bundles folder is made"     "$([ -d "$HOME_DIR/opt/bundles" ] && echo yes || echo no)" "yes"
contains "and mounted into the app"       "$(cat "$HOME_DIR/opt/docker-compose.yml")" "./bundles:/bundles"
contains "and named to the loader"        "$(cat "$HOME_DIR/opt/docker-compose.yml")" "SENTRELLO_BUNDLES_DIR: /bundles"

# --- the installer from a release installs that release ----------------------
#
# GitHub's "latest" never points at a release candidate, so 2.0.0-rc.4's own
# install.sh asked for latest and installed 1.17.15. The release workflow
# writes the version into the copy it publishes; this is that copy.
setup
sed 's/^RELEASE_VERSION=""$/RELEASE_VERSION="0.9.5"/' "$INSTALL" > "$HOME_DIR/install.sh"
out="$(INSTALL="$HOME_DIR/install.sh" run_install SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
check    "a stamped installer pins its own release" "$(dotenv . SENTRELLO_VERSION)" "0.9.5"
contains "and pulls it"                    "$(cat "$PULLED")" "ghcr.io/sentrello/core:0.9.5"
contains "and takes the command from it"   "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.9.5/sentrello"
case "$(cat "$URLS")" in
  *api.github.com*) bad "and never asks GitHub which release is latest" ;;
  *) ok "and never asks GitHub which release is latest" ;;
esac
# A version named on the command line still wins.
setup
sed 's/^RELEASE_VERSION=""$/RELEASE_VERSION="0.9.5"/' "$INSTALL" > "$HOME_DIR/install.sh"
out="$(INSTALL="$HOME_DIR/install.sh" run_install SENTRELLO_VERSION=0.9.1 \
        SENTRELLO_DOMAIN=books.example.com SENTRELLO_ADMIN_EMAIL=owner@example.com)"
check    "SENTRELLO_VERSION still wins over the stamp" "$(dotenv . SENTRELLO_VERSION)" "0.9.1"

# --- the second run ----------------------------------------------------------
#
# People re-run installers: after a failure, after a reboot, because a web page
# told them to. A second run must repair or do nothing, and never quietly keep
# a setting the person just changed.

# The settings they did not touch are still theirs. Nothing is passed here, so
# a re-run that took `hostname -f` for the domain would point the instance at
# this machine's name and break every sign-in with an origin mismatch.
FIRST_SECRET="$(env_of . BETTER_AUTH_SECRET)"
RELEASE=0.9.0 out="$(run_install)"
check "a second run keeps the domain"     "$(env_of . SENTRELLO_BASE_URL)" "https://books.example.com"
check "and the administrator"             "$(env_of . SENTRELLO_ADMIN_EMAIL)" "owner@example.com"
check "and does not roll the secrets"     "$(env_of . BETTER_AUTH_SECRET)" "$FIRST_SECRET"

# And the version it is told to run must move with it. The tag lives in
# compose's .env, which was written once and never again — so a re-run pulled
# the new image, wrote a compose file naming it, and then started the old one.
RELEASE=0.9.1 out="$(run_install)"
check "a re-run moves the running version" "$(dotenv . SENTRELLO_VERSION)" "0.9.1"
contains "and that is what was pulled"     "$(tail -1 "$PULLED")" "core:0.9.1"

# A re-run on a host that cannot reach us must not undo the pin. `latest`
# written over a version number is rollback losing the only thing it can use.
setup
out="$(run_install SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
check "the first run pins a release"       "$(dotenv . SENTRELLO_VERSION)" "0.9.0"
RELEASE="" out="$(run_install)"
check "an offline re-run stays on it"      "$(dotenv . SENTRELLO_VERSION)" "0.9.0"
contains "and says so"                     "$out" "staying on 0.9.0"

# --- a version that is not a release is not installed --------------------------
#
# A tag can have a signed image and no release: 2.0.0-rc.3 is one. Installing
# it pulled and ran it, skipped the command and the update agent, and then
# said to manage it with the command it had just skipped. The release is
# checked first now, and a version that fails is refused before anything is
# pulled or written. GitHub out of reach is said as that, not as a release
# that doesn't exist.
for case in 404 down busy other unnamed; do
  setup
  case "$case" in
    other|unnamed) SUMS="$case" ;;
    *) GONE="$case" ;;
  esac
  out="$(run_install SENTRELLO_VERSION=0.9.3 SENTRELLO_DOMAIN=books.example.com \
          SENTRELLO_ADMIN_EMAIL=owner@example.com)"; code=$?
  SUMS=""; GONE=""
  label="not a release ($case)"
  case "$case" in
    down|busy)
      contains "$label: says GitHub couldn't be reached" "$out" \
        "could not reach GitHub to check the 0.9.3 release, so nothing was installed"
      case "$out" in
        *"has no release"*) bad "$label: and doesn't say the release is missing" ;;
        *) ok "$label: and doesn't say the release is missing" ;;
      esac ;;
    *)
      contains "$label: is refused, and names the version" "$out" \
        "0.9.3 has no release that can be checked, so nothing was installed" ;;
  esac
  case "$case" in
    404)     contains "$label: and says what is missing" "$out" "has no checksums.txt" ;;
    # An older release's list, genuine and signed, served for this one.
    other)   contains "$label: and says whose list it is" "$out" "belongs to 0.8.0, not 0.9.3" ;;
    # Every release up to 2.0.0-rc.2 has a list that names no version.
    unnamed) contains "$label: and says it names no release" "$out" \
               "doesn't say which release it belongs to" ;;
  esac
  check    "$label: exits non-zero" "$code" "1"
  check    "$label: pulls nothing" "$(wc -l < "$PULLED" | tr -d ' ')" "0"
  check    "$label: writes nothing" "$([ -e "$HOME_DIR/opt" ] && echo yes || echo no)" "no"
  case "$out" in
    *"is running"*|*"Manage it with"*) bad "$label: and never says it is running" ;;
    *) ok "$label: and never says it is running" ;;
  esac
done

# --- downloads that are not what the release published ------------------------
#
# The command and the update agent both run as root. Each is checked against
# the release's checksums.txt, and one that does not match, or that the list
# does not name, is not installed; the instance itself still is, and the last
# line names no command that isn't there.
for case in bad missing; do
  setup
  printf '#!/bin/sh\nexit 0\n' > "$BIN/systemctl"; chmod +x "$BIN/systemctl"
  SUMS="$case" out="$(run_install SENTRELLO_DOMAIN=books.example.com \
          SENTRELLO_ADMIN_EMAIL=owner@example.com)"
  contains "checksums $case: the instance still installs" "$out" "Sentrello is running."
  contains "checksums $case: the command is refused" "$out" \
    "the sentrello command from https://github.com/Sentrello/Sentrello/releases/download/v0.9.0 could not be checked"
  check    "checksums $case: and is not put anywhere" "$(grep -c '/sentrello$' "$INSTALLED")" "0"
  contains "checksums $case: and neither is the update agent" "$out" \
    "the update agent from https://github.com/Sentrello/Sentrello/releases/download/v0.9.0 could not be checked"
  case "$out" in
    *"sudo sentrello"*) bad "checksums $case: and the banner doesn't name the command" ;;
    *) ok "checksums $case: and the banner doesn't name the command" ;;
  esac
  contains "checksums $case: but says how to manage it" "$out" "Manage it with: cd $HOME_DIR/opt && docker compose ps"
done

# GitHub unreachable on a first install: there is no version to stay on and
# none to check, so it stops. It used to follow :latest.
setup
RELEASE="" out="$(run_install SENTRELLO_DOMAIN=books.example.com \
          SENTRELLO_ADMIN_EMAIL=owner@example.com)"; code=$?
contains "no version: the install is refused, and says why" "$out" "could not ask GitHub which release is newest"
contains "no version: and how to name one" "$out" "SENTRELLO_VERSION=<version>"
check    "no version: exits non-zero" "$code" "1"
check    "no version: and pulls nothing" "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# A matching download is installed, and its list was asked of cosign with the
# release workflow's identity.
setup
out="$(run_install SENTRELLO_DOMAIN=books.example.com SENTRELLO_ADMIN_EMAIL=owner@example.com)"
# Wherever this host lets it go: /usr/local/bin when writable, else the instance.
check    "a command that matches its checksum is installed" "$(grep -c '/sentrello$' "$INSTALLED")" "1"
contains "after checking the release's checksums.txt" "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.9.0/checksums.txt"
contains "and its signature" "$(cat "$HOME_DIR/cosigned")" \
  "--certificate-oidc-issuer https://token.actions.githubusercontent.com"

# --- migrations fail ---------------------------------------------------------
#
# The containers are up and the schema is not there. Whatever this says is the
# only thing standing between the customer and a machine they cannot read.
setup
FAIL_MIGRATE="relation already exists" \
  out="$(run_install SENTRELLO_DOMAIN=books.example.com \
         SENTRELLO_ADMIN_EMAIL=owner@example.com || true)"
case "$out" in
  *"is running"*) bad "a failed migration does not claim the instance is running" ;;
  *) ok "a failed migration does not claim the instance is running" ;;
esac
contains "and says what state the machine is in" "$out" "started"
contains "and names something to run next"       "$out" "docker compose logs app"
case "$out" in
  *"sentrello logs"*) bad "and not a command that isn't installed yet" ;;
  *) ok "and not a command that isn't installed yet" ;;
esac

# --- an unattended install missing an answer ---------------------------------
#
# Half the answers are collected inside a command substitution, so a `die` in
# there wrote its reason into the variable instead of onto the screen: with
# `set -e` the assignment ended the run, and somebody provisioning a server
# from cloud-init got six lines about the container engine and no instance.
setup
out="$(run_install SENTRELLO_DOMAIN=books.example.com || true)"
contains "a missing answer says which one"   "$out" "Administrator email"
contains "and names the variable to set"     "$out" "SENTRELLO_"
case "$out" in
  *"is running"*) bad "and does not claim the instance is running" ;;
  *) ok "and does not claim the instance is running" ;;
esac

# --- the management command could not be downloaded --------------------------
#
# The last line of a successful install tells people to manage it with
# `sentrello`. When the download failed, nothing said so, and the command they
# were told to use did not exist.
setup
NO_CLI=1 out="$(run_install SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
contains "a missing sentrello command is admitted" "$out" "could not download"
case "$out" in
  *"sudo sentrello"*) bad "and the banner doesn't name it" ;;
  *) ok "and the banner doesn't name it" ;;
esac

# --- nothing lands on a predictable path in /tmp -----------------------------
#
# Both downloads went to a fixed name in a world-writable directory and were
# fetched by root. Any local account could point that name at a file of its
# choosing beforehand.
contains "no fixed /tmp path is used" \
  "$(grep -c '/tmp/sentrello' "$INSTALL" | tr -d ' ')" "0"

# --- nothing asks for a licence, a key, or permission to report ----------------
#
# Sentrello is free software. Every module is in the image, so there is nothing
# to unlock, nothing to download per module, and nobody to report to.
for gone in 'licen[cs]e' 'telemetry' 'usage report' 'sentrello\.com'; do
  if grep -qiE "$gone" "$INSTALL"; then
    bad "the installer no longer mentions $gone"
  else
    ok "the installer no longer mentions $gone"
  fi
done

# --- an instance can say why it was slow -------------------------------------
#
# The customer is the operator here: no support engineer has a shell on their
# box, so anything the database does not record about itself can never be
# found out afterwards. A 2026-09-27 audit found an instance with no
# slow-query log, no lock log, no statement statistics and no I/O timing.
#
# Checked as text in the compose file rather than by starting a server,
# because what goes wrong is somebody deleting a line, not Postgres refusing
# a setting it has had for a decade.
for setting in \
  "shared_preload_libraries=pg_stat_statements" \
  "track_io_timing=on" \
  "track_activity_query_size=32768" \
  "log_min_duration_statement=1000" \
  "log_lock_waits=on" \
  "autovacuum_vacuum_scale_factor=0.05"
do
  if grep -q -- "$setting" "$INSTALL"; then
    ok "the database is told $setting"
  else
    bad "the database is told $setting"
  fi
done

# The compose file is written through an unquoted heredoc, so a backtick in one
# of its comments is a command substitution: the installer ran
# `EXPLAIN (ANALYZE, BUFFERS)` as a shell command and printed "command not
# found" four times into the middle of an install. Read the file it wrote.
setup
out="$(run_install SENTRELLO_DOMAIN=books.example.com SENTRELLO_ADMIN_EMAIL=owner@example.com)"
contains "the compose file keeps its comments as written" \
  "$(cat "$HOME_DIR/opt/docker-compose.yml")" '`EXPLAIN (ANALYZE, BUFFERS)`'
case "$out" in
  *"command not found"*) bad "and the install runs nothing out of them" ;;
  *) ok "and the install runs nothing out of them" ;;
esac

# And the view itself, which the library alone does not create. It is allowed
# to fail — a managed Postgres may not hand out a superuser — so what is
# asserted is that the failure is survivable and admitted, not that it works.
if grep -q "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" "$INSTALL"; then
  ok "the statement statistics view is created"
else
  bad "the statement statistics view is created"
fi
if grep -q "statement statistics unavailable" "$INSTALL"; then
  ok "a database that refuses the extension does not fail the install"
else
  bad "a database that refuses the extension does not fail the install"
fi

# --- a backup happens without anybody remembering ----------------------------
#
# Until 2026-09-27 nothing on a customer's machine ever took one. The CLI has
# always had `sentrello backup`, and `update` and `rollback` each take one
# first — so the real recovery point was not "last night", it was "the last
# time you ran an update", which for a business that never updates is never.
#
# The unit names carry a suffix when the instance is not at the default home, so
# these look for the shape rather than the literal: a machine can hold two
# instances, and until 29 September the second one's install *overwrote* the
# first's timer and update units — both then pointed at the newcomer and the
# older instance silently stopped being backed up.
for unit in "BACKUP_UNIT}.service" "BACKUP_UNIT}.timer"; do
  if grep -q "$unit" "$INSTALL"; then
    ok "the installer writes \${$unit"
  else
    bad "the installer writes \${$unit"
  fi
done
if grep -q 'UNIT_SUFFIX="-\$(basename' "$INSTALL"; then
  ok "a second instance gets its own unit names"
else
  bad "a second instance gets its own unit names"
fi
# And the name does not stutter: /opt/sentrello-demo is `sentrello-backup-demo`,
# not `sentrello-backup-sentrello-demo`.
if grep -q "sed 's/\^sentrello-//'" "$INSTALL"; then
  ok "and the name does not repeat ours"
else
  bad "and the name does not repeat ours"
fi
if grep -q 'if \[ "\$SENTRELLO_HOME" != "/opt/sentrello" \]' "$INSTALL"; then
  ok "and the default home keeps the names the documentation names"
else
  bad "and the default home keeps the names the documentation names"
fi
if grep -q "backup scheduled" "$INSTALL"; then
  ok "the timer takes a labelled backup, so pruning can tell it from a manual one"
else
  bad "the timer takes a labelled backup, so pruning can tell it from a manual one"
fi
if grep -q 'systemctl enable --now \${BACKUP_UNIT}.timer' "$INSTALL"; then
  ok "the timer is enabled, not merely installed"
else
  bad "the timer is enabled, not merely installed"
fi
# --- the units, read back rather than grepped for ----------------------------
#
# Five assertions above look for strings in this installer, and all five passed
# for three days while **every nightly backup on every ordinary install failed**
# with 203/EXEC: the unit named `$SENTRELLO_HOME/sentrello`, and the command is
# installed into /usr/local/bin unless that cannot be written — which a fake
# install cannot, so nothing here ever exercised the shape every install gets.
# Found by running the published installer and reading `systemctl status`.
#
# Three fakes make the units readable: `SENTRELLO_UNIT_DIR` writes them into a
# temporary directory, `systemctl` says yes, and `sudo` runs its arguments
# rather than refusing — which is only safe *because* the first two are fakes.
setup
UNITS="$HOME_DIR/units"
mkdir -p "$UNITS"
printf '#!/bin/sh\nexit 0\n' > "$BIN/systemctl"
printf '#!/bin/sh\nexec "$@"\n' > "$BIN/sudo"
chmod +x "$BIN/systemctl" "$BIN/sudo"
out="$(SENTRELLO_UNIT_DIR="$UNITS" run_install \
        SENTRELLO_DOMAIN=books.example.com SENTRELLO_ADMIN_EMAIL=owner@example.com)"

exec_of() { sed -n 's/^ExecStart=//p' "$1" 2>/dev/null | head -1; }
# The suffix comes from the home's basename, and a test's home is a temporary
# directory ending in /opt — so these are `-opt`, exactly as a second instance
# at /opt/sentrello-demo is `-demo`.
backup="$UNITS/sentrello-backup-opt.service"
if [ -f "$backup" ]; then
  ok "the backup unit is written where systemd would read it"
else
  bad "the backup unit is written where systemd would read it (have $(ls "$UNITS" 2>/dev/null | tr '\n' ' '))"
fi
contains "and takes a labelled backup" "$(exec_of "$backup")" "backup scheduled"

# The whole point: it execs the command where the install actually put it, which
# on every ordinary install is /usr/local/bin and never the instance directory.
cmd="$(exec_of "$backup" | cut -d' ' -f1)"
check "and execs the command where it was installed" "$cmd" "/usr/local/bin/sentrello"
case "$cmd" in
  "$HOME_DIR"/opt/*) bad "and not a copy inside the instance that is not there" ;;
  *) ok "and not a copy inside the instance that is not there" ;;
esac

# The update units name the agent, which does live in the instance directory.
agent="$(exec_of "$UNITS/sentrello-update-opt.service" | cut -d' ' -f1)"
check "the update unit execs the agent in the instance" "$agent" "$HOME_DIR/opt/update-agent.sh"

# A second instance writes its own units and leaves the first one's alone.
out="$(SENTRELLO_UNIT_DIR="$UNITS" run_install SENTRELLO_HOME="$HOME_DIR/second" \
        SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
if [ -f "$UNITS/sentrello-backup-second.service" ]; then
  ok "a second instance writes its own backup unit"
else
  bad "a second instance writes its own backup unit (have $(ls "$UNITS" | tr '\n' ' '))"
fi
check "and the first instance's unit still names its own home" \
  "$(sed -n 's/^WorkingDirectory=//p' "$backup" | head -1)" "$HOME_DIR/opt"

# And the install proves the unit rather than promising it: the first run
# happens there and then, so a unit that cannot exec its command is a red line
# in front of the person installing rather than a silent failure every night.
contains "the install takes the first backup itself" "$out" "one has been taken now"
rm -f "$BIN/systemctl"
printf '#!/bin/sh\nexit 1\n' > "$BIN/sudo"; chmod +x "$BIN/sudo"

# A host without systemd must still install. The backup is a warning, never a
# failure — an instance with no schedule is worse off than one with, and far
# better off than one that would not install.
if grep -q "could not schedule backups" "$INSTALL"; then
  ok "a host that refuses the timer still installs"
else
  bad "a host that refuses the timer still installs"
fi
# And the pruning, which is the other half: without it the disk fills, and a
# full disk is how a database stops.
#
# Looked for as the call. This matched `sentrello-scheduled-` — the glob in the
# nightly prune's own inline copy of a function that already existed, which
# removed the dump and left its attachment archive behind for ever. A check that
# matches a copy is a check that keeps the copy.
if grep -q "prune_backups scheduled 14" "$(dirname "$INSTALL")/sentrello"; then
  ok "scheduled backups are pruned"
else
  bad "scheduled backups are pruned"
fi

# --- Podman starts the instance again after a reboot --------------------------
#
# Podman has no daemon to honour `restart: unless-stopped`, and the unit that
# does, podman-restart.service, ships disabled. A real Rocky install came back
# from a reboot with both containers `Exited (0)`. These run the installer
# against a podman and a systemctl that write down what they were asked, with
# SENTRELLO_ENGINE=podman so a real docker on this machine is never chosen.
podman_host() {
  setup
  mv "$BIN/docker" "$BIN/podman"
  CALLS="$HOME_DIR/systemctl"; : > "$CALLS"
  # Every unit exists and none is enabled, unless $NO_RESTART_UNIT says the
  # podman-restart one is missing.
  cat > "$BIN/systemctl" <<EOF
#!/bin/sh
echo "\$*" >> "$CALLS"
case "\$*" in
  *is-enabled*) exit 1 ;;
  *"cat podman-restart.service"*) [ -n "\${NO_RESTART_UNIT:-}" ] && exit 1; exit 0 ;;
esac
exit 0
EOF
  printf '#!/bin/sh\necho Linger=yes\n' > "$BIN/loginctl"
  chmod +x "$BIN/systemctl" "$BIN/loginctl"
  mkdir -p "$HOME_DIR/units"
}
install_on_podman() {
  run_install SENTRELLO_ENGINE=podman SENTRELLO_UNIT_DIR="$HOME_DIR/units" SENTRELLO_DOMAIN=books.example.com \
    SENTRELLO_ADMIN_EMAIL=owner@example.com
}
enabled_restart() { grep -c "enable podman-restart.service" "$CALLS" | tr -d ' '; }

# As root. `id` says 0 and `chown` says yes, so nothing here needs a real root.
podman_host
printf '#!/bin/sh\ncase "$1" in -un) echo root ;; *) echo 0 ;; esac\n' > "$BIN/id"
printf '#!/bin/sh\nexit 0\n' > "$BIN/chown"
chmod +x "$BIN/id" "$BIN/chown"
out="$(install_on_podman)"
contains "rootful podman: the install finishes" "$out" "Sentrello is running."
check    "rootful podman: podman-restart is enabled system-wide" \
  "$(grep -c '^enable podman-restart.service$' "$CALLS" | tr -d ' ')" "1"
contains "rootful podman: and says so" "$out" "enabled podman-restart.service"
# A second run of the installer finds it on and leaves it alone.
sed -i 's/\*is-enabled\*) exit 1/*is-enabled*) exit 0/' "$BIN/systemctl"
: > "$CALLS"
out="$(install_on_podman)"
contains "rootful podman: a second run finishes" "$out" "Sentrello is running."
check    "rootful podman: and does not enable it again" "$(enabled_restart)" "0"

# Rootless, as whoever runs this suite: the user's own manager.
podman_host
out="$(install_on_podman)"
contains "rootless podman: the install finishes" "$out" "Sentrello is running."
check    "rootless podman: podman-restart is enabled for the user" \
  "$(grep -c '^--user enable podman-restart.service$' "$CALLS" | tr -d ' ')" "1"
case "$(cat "$CALLS")" in
  *"--user enable --now podman.socket"*) bad "rootless podman: with lingering already on, nothing else is asked for" ;;
  *) ok "rootless podman: with lingering already on, nothing else is asked for" ;;
esac

# A Podman without the unit still installs, and says what that means.
podman_host
out="$(NO_RESTART_UNIT=1 install_on_podman)"
contains "no podman-restart unit: the install still finishes" "$out" "Sentrello is running."
contains "no podman-restart unit: and says it will not come back by itself" "$out" \
  "will not start by itself after a reboot"
check    "no podman-restart unit: and enables nothing" "$(enabled_restart)" "0"

# Docker's daemon honours restart policies itself; nothing Podman is touched.
setup
CALLS="$HOME_DIR/systemctl"; : > "$CALLS"
printf '#!/bin/sh\necho "$*" >> "%s"\nexit 0\n' "$CALLS" > "$BIN/systemctl"
chmod +x "$BIN/systemctl"
out="$(run_install SENTRELLO_UNIT_DIR="$HOME_DIR" SENTRELLO_DOMAIN=books.example.com \
        SENTRELLO_ADMIN_EMAIL=owner@example.com)"
contains "docker: the install finishes" "$out" "Sentrello is running."
case "$(cat "$CALLS")" in
  *podman*) bad "docker: and nothing about podman is asked of systemd" ;;
  *) ok "docker: and nothing about podman is asked of systemd" ;;
esac

# --- a Podman with no compose provider, on Rocky ------------------------------
#
# `dnf install podman-compose` answers "No match for argument" on Rocky 10
# until EPEL is on, so the message has to say to turn it on.
setup
printf '#!/bin/sh\nexit 1\n' > "$BIN/podman"; chmod +x "$BIN/podman"
printf 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\n' > "$HOME_DIR/rocky"
printf 'NAME="Fedora Linux"\nID=fedora\n' > "$HOME_DIR/fedora"
# Only this directory's stubs plus the basics, so a podman-compose installed
# somewhere else on the machine running this cannot answer instead.
nocompose() {
  ( PATH="$BIN:/usr/bin:/bin" SENTRELLO_ENGINE=podman SENTRELLO_OS_RELEASE="$1" \
      bash "$INSTALL" 2>&1 )
}
if [ -x /usr/bin/podman-compose ] || [ -x /bin/podman-compose ]; then
  ok "no compose provider: skipped, this machine has one in /usr/bin"
else
  out="$(nocompose "$HOME_DIR/rocky")"
  contains "no compose provider on Rocky: names EPEL" "$out" \
    "sudo dnf install -y epel-release && sudo dnf install -y podman-compose"
  out="$(nocompose "$HOME_DIR/fedora")"
  case "$out" in
    *epel*) bad "no compose provider on Fedora: does not send you to EPEL" ;;
    *) ok "no compose provider on Fedora: does not send you to EPEL" ;;
  esac
  contains "no compose provider on Fedora: says what to install" "$out" "dnf install podman-compose"
fi

printf '\n  %s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
