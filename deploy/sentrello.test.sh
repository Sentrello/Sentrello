#!/usr/bin/env bash
# Tests for the `sentrello` command, against a fake instance directory and a
# fake container engine. Nothing here starts a container or touches a network.
#
#   bash deploy/sentrello.test.sh
#
# `update` is the one that matters. It runs on somebody else's machine, usually
# unattended, and its failure mode is the worst kind: 0.5.0 shipped a version
# where an empty answer from the version lookup made the whole command exit
# after printing one line — no error, no update, exit status zero. It took
# building a release and watching the update path to notice, which is exactly
# the kind of thing a test should have said in two seconds.
set -uo pipefail

CLI="$(cd "$(dirname "$0")" && pwd)/sentrello"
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

# A throwaway instance: an .env, a compose file, and fakes for docker and curl
# that record what they were asked for.
setup() {
  HOME_DIR="$(mktemp -d)"
  mkdir -p "$HOME_DIR"/{data,bin,backups,secrets}
  PULLED="$HOME_DIR/pulled"
  : > "$PULLED"
  URLS="$HOME_DIR/urls"
  : > "$URLS"

  # The CLI reads secrets/.env for credentials and ./.env for the version,
  # which is how a real instance is laid out.
  cat > "$HOME_DIR/secrets/.env" <<EOF
BETTER_AUTH_SECRET=not-used-here
${1:-}
EOF
  cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=0.4.4
CORE_IMAGE=ghcr.io/sentrello/core
EOF

  cat > "$HOME_DIR/docker-compose.yml" <<'EOF'
services:
  app:
    image: ${CORE_IMAGE}:${SENTRELLO_VERSION}
    ports: ["127.0.0.1:3000:3000"]
EOF

  # docker: records a pull, says yes to everything else.
  cat > "$HOME_DIR/bin/docker" <<EOF
#!/bin/sh
# A dump that is not empty, because \`make_backup\` refuses an empty one — and
# rightly: an empty dump is a failure that reported success, and the cheap place
# to notice is here rather than during somebody's restore. Without this the
# backup command could not be tested at all.
for a in "\$@"; do
  [ "\$a" = "pg_dump" ] && { echo "-- a dump"; exit 0; }
done
# A restore pipes the dump into psql. Read it, as psql would, or gzip on the
# other end of the pipe can die of SIGPIPE and fail the restore by chance.
case " \$* " in
  *" psql "*) case " \$* " in *" -c "*) ;; *) cat >/dev/null ;; esac ;;
esac
# The app container's image: \$IMAGE_VERSION, when a test gives it one, is
# the version baked into it; unset, there is no container.
case "\$1" in
  pull) [ -n "\${PULL_EXIT:-}" ] && exit "\$PULL_EXIT"; echo "\$2" >> "$PULLED" ;;
  compose)
    case " \$* " in
      *" ps -aq app "*) [ -n "\${IMAGE_VERSION:-}" ] && echo app-container ;;
    esac ;;
  inspect)
    [ -n "\${IMAGE_VERSION:-}" ] && printf 'PATH=/usr/bin\nSENTRELLO_VERSION=%s\n' "\$IMAGE_VERSION" ;;
  *) ;;
esac
exit 0
EOF

  # curl: GitHub's latest release is whatever the test put in ANSWER, and —
  # when there is nothing — failing the way the real one does. `-f` exits 22 on
  # an HTTP error, and that exit status travelling out of a pipeline is what
  # used to end the whole command. A fake that always succeeds would have
  # proved nothing. \$HEALTH lets a test say the instance never came back,
  # which is the case \`update\` used to call "done".
  #
  # Asked for its \`-w '%{http_code}'\`, it answers as a real one would: 404
  # for a release with no checksums.txt (\$SUMS=none), 000 for a host it
  # can't reach (\$SUMS=down) and 502 for GitHub having a bad minute
  # (\$SUMS=busy).
  cat > "$HOME_DIR/bin/curl" <<EOF
#!/bin/sh
out=""; prev=""; url=""; w=""
for a in "\$@"; do
  [ "\$prev" = "-o" ] && out="\$a"
  [ "\$prev" = "-w" ] && w=1
  case "\$a" in http*) url="\$a" ;; esac
  prev="\$a"
done
echo "\$url" >> "$URLS"
case "\$url:\${SUMS:-good}" in
  */download/*:down) [ -n "\$w" ] && printf 000; exit 7 ;;
  */download/*:busy) [ -n "\$w" ] && printf 502; exit 22 ;;
esac
case "\$url" in
  *healthz*) printf '%s' "\${HEALTH:-{\"status\":\"ok\",\"version\":\"0.0.0\"}}"; exit 0 ;;
  *api.github.com*)
    if [ -z "\${ANSWER:-}" ]; then exit 22; fi
    printf '{\n  "tag_name": "v%s"\n}\n' "\$ANSWER"
    exit 0 ;;
  # The bundle, standing for whoever signed it: the release workflow on main
  # unless \$SIGNED_BY names another identity.
  */checksums.txt.sigstore.json)
    [ -n "\$out" ] && printf '%s' "\${SIGNED_BY:-https://github.com/Sentrello/Sentrello/.github/workflows/release.yml@refs/heads/main}" > "\$out"
    exit 0 ;;
  # The release's checksums: right by default, and wrong, short of an entry,
  # absent, for another release or naming none when \$SUMS says so. The first
  # line names the release the URL asked for, as release.yml writes it.
  */checksums.txt)
    if [ "\${SUMS:-good}" = none ]; then [ -n "\$w" ] && printf 404; exit 22; fi
    sum="\$(printf '#!/bin/sh\nexit 0\n' | sha256sum | cut -d' ' -f1)"
    [ "\${SUMS:-good}" = bad ] && sum=0000000000000000000000000000000000000000000000000000000000000000
    ver="\$(printf '%s' "\$url" | sed -n 's|.*/download/v\([^/]*\)/checksums.txt\$|\1|p')"
    [ "\${SUMS:-good}" = other ] && ver=0.4.9
    {
      [ "\${SUMS:-good}" = unnamed ] || printf '# sentrello %s\n' "\$ver"
      [ "\${SUMS:-good}" = missing ] || printf '%s  sentrello\n%s  update-agent.sh\n' "\$sum" "\$sum"
      printf '%s  sentrello_0.5.0.sbom.spdx.json\n' "\$sum"
    } > "\$out"
    exit 0 ;;
  */download/*)
    [ -n "\$out" ] && printf '#!/bin/sh\nexit 0\n' > "\$out"
    exit 0 ;;
esac
exit 22
EOF

  # The waits in `update` and `rollback` are real seconds on a real host and
  # nothing at all here.
  printf '#!/bin/sh\nexit 0\n' > "$HOME_DIR/bin/sleep"

  # cosign: records what it was asked, and passes only when the identity it
  # was told to expect is exactly the one in the bundle, as the real one does.
  # \$COSIGN_EXIT fails it outright.
  cat > "$HOME_DIR/bin/cosign" <<EOF
#!/bin/sh
echo "\$*" >> "$HOME_DIR/cosigned"
[ -n "\${COSIGN_EXIT:-}" ] && exit "\$COSIGN_EXIT"
bundle=""; want=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--bundle" ] && bundle="\$a"
  [ "\$prev" = "--certificate-identity" ] && want="\$a"
  prev="\$a"
done
[ -n "\$want" ] && [ "\$(cat "\$bundle")" = "\$want" ]
EOF
  SUMS=""; COSIGN_EXIT=""; SIGNED_BY=""

  chmod +x "$HOME_DIR/bin/docker" "$HOME_DIR/bin/curl" "$HOME_DIR/bin/sleep" "$HOME_DIR/bin/cosign"
}

run_update() {
  ( cd "$HOME_DIR" \
    && SENTRELLO_HOME="$HOME_DIR" PATH="${RUN_PATH:-$HOME_DIR/bin:$PATH}" ANSWER="${ANSWER:-}" \
       HEALTH="${HEALTH:-}" SUMS="${SUMS:-}" COSIGN_EXIT="${COSIGN_EXIT:-}" \
       SIGNED_BY="${SIGNED_BY:-}" \
       bash "$CLI" update --no-backup 2>&1 )
}

echo "sentrello update"

# --- GitHub cannot be reached -------------------------------------------------
# A rate limit, a 502, a machine with no route out. curl exits 22, pipefail
# carries it out of the pipeline, and the assignment ended the script under
# `set -e`: one line of output, no update, and an exit status nothing was
# reading. It used to fall back to the `latest` tag; that has no release to
# check, so now it stops and says why.
setup ""
ANSWER="" out="$(run_update)"; code=$?
contains "an unreachable GitHub stops the update, and says why" "$out" "could not ask GitHub which release is newest"
contains "and how to name one instead" "$out" "sentrello update <version>"
check    "and exits non-zero"  "$code" "1"
check    "and pulls nothing"   "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# --- the latest release is the target ----------------------------------------
setup ""
# An installed command somewhere this user can write, so the refresh at the
# end of an update runs instead of stopping at sudo.
printf '#!/bin/sh\n# the old one\n' > "$HOME_DIR/bin/sentrello"
chmod +x "$HOME_DIR/bin/sentrello"
ANSWER=0.5.0 out="$(run_update)"
contains "the latest release is the target" "$out" "updating to 0.5.0"
contains "and that is what is pulled"       "$(cat "$PULLED")" "core:0.5.0"
contains "it asks the repository the app asks" "$(cat "$URLS")" \
  "api.github.com/repos/Sentrello/Sentrello/releases/latest"
# The command is refreshed from the release it just installed, so the two match.
contains "and the command comes from that release" "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.5.0/sentrello"
contains "and says it was replaced" "$out" "the sentrello command was updated too"
contains "after checking it against that release's checksums" "$(cat "$URLS")" \
  "github.com/Sentrello/Sentrello/releases/download/v0.5.0/checksums.txt"
contains "whose signature names the release workflow" "$(cat "$HOME_DIR/cosigned")" \
  "--certificate-identity https://github.com/Sentrello/Sentrello/.github/workflows/release.yml@refs/heads/main"
contains "and GitHub's issuer" "$(cat "$HOME_DIR/cosigned")" \
  "--certificate-oidc-issuer https://token.actions.githubusercontent.com"

# --- already on the newest release: no backup, nothing pulled -----------------
# A full dump takes minutes on a large database, and someone checking for an
# update does it every time. So "nothing to do" is decided before the backup.
# run_update passes --no-backup, which would hide one, so this runs update as
# a person does, against a database a backup could dump.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
out="$(cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" ANSWER=0.5.0 \
  HEALTH='{"status":"ok","version":"0.5.0"}' bash "$CLI" update 2>&1)"; code=$?
contains "on the newest release, update has nothing to do" "$out" \
  "already on 0.5.0, and the newest release is 0.5.0; nothing to do"
check    "and exits zero"      "$code" "0"
check    "and takes no backup" "$(find "$HOME_DIR/backups" -type f | wc -l | tr -d ' ')" "0"
check    "and pulls nothing"   "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# --- a download that is not what the release published ------------------------
#
# The command runs as root on every update. One that does not match the
# release's checksums.txt, that the list does not name, or whose list is
# missing or unsigned, is refused, and the old command stays where it was.
for case in bad missing; do
  setup ""
  printf '#!/bin/sh\n# the old one\n' > "$HOME_DIR/bin/sentrello"
  chmod +x "$HOME_DIR/bin/sentrello"
  if [ "$case" = cosign ]; then
    COSIGN_EXIT=1 ANSWER=0.5.0 out="$(run_update)"
  elif [ "$case" = branch ]; then
    # The release workflow, run from a branch somebody pushed: a real
    # signature, from the wrong place.
    SIGNED_BY="https://github.com/Sentrello/Sentrello/.github/workflows/release.yml@refs/heads/someones-branch" \
      ANSWER=0.5.0 out="$(run_update)"
  else
    SUMS="$case" ANSWER=0.5.0 out="$(run_update)"
  fi
  SUMS=""; COSIGN_EXIT=""; SIGNED_BY=""
  case "$case" in
    bad)     why="sentrello does not match the release's checksums.txt" ;;
    missing) why="has no entry for sentrello" ;;
  esac
  contains "checksums $case: the command is refused, and says why" "$out" "$why"
  contains "checksums $case: and the old command stays" "$(cat "$HOME_DIR/bin/sentrello")" "# the old one"
  contains "checksums $case: and it says how to replace it by hand" "$out" "install -m 755"
  contains "checksums $case: and the update itself still finishes" "$out" "done"
done

# --- a version with no release is not installed ------------------------------
#
# A tag can have a signed image and no release: 2.0.0-rc.3 has both and no
# checksums.txt. `update 2.0.0-rc.3` pulled it, ran it, said done and exited
# 0, and the command refresh skipped the 404 without a word. A list that is
# missing, unsigned, signed from a branch, for another release or naming none
# now stops the update before anything is pulled, named or not.
for case in none other unnamed cosign branch; do
  for asked in "" 0.5.0; do
    setup ""
    printf '#!/bin/sh\n# the old one\n' > "$HOME_DIR/bin/sentrello"
    chmod +x "$HOME_DIR/bin/sentrello"
    case "$case" in
      cosign) COSIGN_EXIT=1 ;;
      branch) SIGNED_BY="https://github.com/Sentrello/Sentrello/.github/workflows/release.yml@refs/heads/someones-branch" ;;
      *) SUMS="$case" ;;
    esac
    out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
            ANSWER=0.5.0 SUMS="$SUMS" COSIGN_EXIT="$COSIGN_EXIT" SIGNED_BY="$SIGNED_BY" \
            bash "$CLI" update $asked --no-backup 2>&1 )"; code=$?
    SUMS=""; COSIGN_EXIT=""; SIGNED_BY=""
    case "$case" in
      none)    why="has no checksums.txt" ;;
      # An older release's list, genuine and signed, served for this one.
      other)   why="belongs to 0.4.9, not 0.5.0" ;;
      # Every release up to 2.0.0-rc.2 has a list that names no version.
      unnamed) why="doesn't say which release it belongs to" ;;
      cosign)  why="is not signed by Sentrello's release workflow" ;;
      branch)  why="is not signed by Sentrello's release workflow" ;;
    esac
    label="no release ($case${asked:+, named})"
    contains "$label: the update is refused, and says why" "$out" "$why"
    contains "$label: and names the version" "$out" "0.5.0 has no release that can be checked"
    check    "$label: and exits non-zero" "$code" "1"
    check    "$label: and pulls nothing" "$(wc -l < "$PULLED" | tr -d ' ')" "0"
    check    "$label: and leaves the version alone" "$(grep '^SENTRELLO_VERSION=' "$HOME_DIR/.env")" "SENTRELLO_VERSION=0.4.4"
    contains "$label: and the old command stays" "$(cat "$HOME_DIR/bin/sentrello")" "# the old one"
    case "$out" in
      *done*) bad "$label: and never says done (got '$out')" ;;
      *) ok "$label: and never says done" ;;
    esac
  done
done

# --- GitHub can't be reached ---------------------------------------------------
#
# With github.com blocked, \`update 2.0.0-rc.5\` said rc.5 had no release.
# It has one; nobody could ask. Out of reach, or answering with its own
# error, is said as that, and nothing is pulled either way.
for case in down busy; do
  setup ""
  SUMS="$case" out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
          ANSWER=0.5.0 SUMS="$case" bash "$CLI" update 0.5.0 --no-backup 2>&1 )"; code=$?
  SUMS=""
  label="unreachable ($case)"
  contains "$label: says GitHub couldn't be reached" "$out" \
    "could not reach GitHub to check the 0.5.0 release, so nothing was pulled or changed. Try again later."
  case "$out" in
    *"has no release"*) bad "$label: and doesn't say the release is missing" ;;
    *) ok "$label: and doesn't say the release is missing" ;;
  esac
  check    "$label: exits non-zero" "$code" "1"
  check    "$label: pulls nothing" "$(wc -l < "$PULLED" | tr -d ' ')" "0"
done

# --- no cosign on the host ---------------------------------------------------
# Checksums only, said once, and the command is still replaced.
setup ""
rm -f "$HOME_DIR/bin/cosign"
printf '#!/bin/sh\n# the old one\n' > "$HOME_DIR/bin/sentrello"
chmod +x "$HOME_DIR/bin/sentrello"
NO_COSIGN_PATH="$(printf '%s' "$PATH" | tr ':' '\n' | while read -r d; do
  [ -x "$d/cosign" ] || printf '%s:' "$d"; done)"
RUN_PATH="$HOME_DIR/bin:$NO_COSIGN_PATH" ANSWER=0.5.0 out="$(run_update)"
RUN_PATH=""
contains "without cosign the command is still checked and replaced" "$out" "the sentrello command was updated too"
check    "and that is said once" "$(printf '%s\n' "$out" | grep -c 'cosign is not installed')" "1"

# --- nothing to update means no backup and no pull ---------------------------
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
ANSWER=0.5.0 HEALTH='{"status":"ok","version":"0.5.0"}' out="$(
  cd "$HOME_DIR" \
    && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" ANSWER=0.5.0 \
       HEALTH='{"status":"ok","version":"0.5.0"}' bash "$CLI" update 2>&1
)"
contains "an up-to-date instance says nothing to do" "$out" "nothing to do"
check    "and does not take a pre-update backup" "$(ls -A "$HOME_DIR/backups")" ""
check    "and does not pull an image" "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# --- a version somebody asked for by name ------------------------------------
setup ""
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        ANSWER=0.5.0 bash "$CLI" update 0.4.9 --no-backup 2>&1 )"
# A newer release appearing in the seconds since the button was pressed must
# not arrive instead of the one it named.
contains "a named version wins over the served one" "$out" "updating to 0.4.9"

# --- and nonsense is refused -------------------------------------------------
setup ""
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" update '0.1.0; rm -rf /' --no-backup 2>&1 )"
contains "a version that is not a version is refused" "$out" "not a version number"

# --- "done" over an instance that never came back ----------------------------
#
# Everything an update does can succeed and still leave nobody able to sign in:
# a new image that exits on boot, a module that fails to load, a schema that
# migrated but an app that will not start against it. This printed "done" over
# all of that — and the Settings screen, reading the agent's status file, said
# "Updated to 0.5.0." The customer stops looking, and the instance is down.
#
# The one thing this script must never say is "ready" before it is.
setup ""
ANSWER=0.5.0 HEALTH='{"status":"starting"}' out="$(run_update || true)"
case "$out" in
  *done*) bad "an update that leaves the app down does not say done (got '$out')" ;;
  *) ok "an update that leaves the app down does not say done" ;;
esac
contains "and it names the way back"       "$out" "sentrello rollback"
contains "and where to look"               "$out" "sentrello logs"

# The other half, or the check above could be a `die` somebody left in.
setup ""
HEALTH='' ANSWER=0.5.0 out="$(run_update)"
contains "a healthy update still says done" "$out" "done"

# --- the two ways back in when nobody can sign in -----------------------------
# Both run inside the app container against the database, and both are the
# answer to a locked-out sole administrator — one for a forgotten password, one
# for a lockout that has not lifted yet. A missing address must be refused
# before anything reaches a container, or the error a locked-out owner sees is
# whatever the container says rather than the usage line.
setup ""
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" unlock 2>&1 || true )"
contains "unlock without an address says how to call it" "$out" "usage: sentrello unlock"

out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" reset-password 2>&1 || true )"
contains "reset-password without an address says how to call it" "$out" \
  "usage: sentrello reset-password"

# And both are listed by the help, which is generated from the comment header —
# a command somebody cannot discover is a command they will not find at 2am.
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" nonsense 2>&1 || true )"
contains "the help lists unlock" "$out" "sentrello unlock"
contains "the help lists reset-password" "$out" "sentrello reset-password"
# Nothing to buy, so nothing to fetch: the commands that did are gone, and the
# help must not offer them.
case "$out" in
  *"sentrello activate"*|*"sentrello add"*) bad "the help offers no licence commands (got '$out')" ;;
  *) ok "the help offers no licence commands" ;;
esac
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" activate 2>&1 || true )"
contains "activate is not a command any more" "$out" "sentrello status"

# --- status on a Podman host --------------------------------------------------
# podman-compose does not take Docker Compose's --format, and answers with its
# usage text. That used to be swallowed by `2>/dev/null || true`, so `sentrello
# status` on a Podman host printed a heading, a blank line and nothing else —
# the first command anybody runs when something is wrong, telling them nothing.
# Verified against podman-compose 1.0.6 on a real Ubuntu host before this test
# was written; the fake below reproduces exactly that refusal.
setup ""
cat > "$HOME_DIR/bin/docker" <<'EOF'
#!/bin/sh
# Refuses --format the way podman-compose does, and lists plainly otherwise.
for a in "$@"; do
  if [ "$a" = "--format" ]; then
    echo "usage: podman-compose [-h] [-v]" >&2
    exit 1
  fi
done
case "$1" in
  compose) shift ;;
esac
[ "$1" = "ps" ] && echo "CONTAINER  sentrello_app_1  Up 2 minutes"
exit 0
EOF
chmod +x "$HOME_DIR/bin/docker"
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" status 2>&1 || true )"
contains "status falls back when --format is refused" "$out" "sentrello_app_1"

# --- "an update is available", which must clear once you have taken it --------
#
# `SENTRELLO_VERSION` can be the literal string `latest` — the tag the instance
# follows, not the version it runs. Comparing the latest release against it
# made `"0.20.1" != "latest"` true for ever, so a freshly updated instance
# still said an update was available. A notice that never clears is one people
# stop reading, including the release carrying a security fix. Found on a real
# server, minutes after a clean install.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
CORE_IMAGE=ghcr.io/sentrello/core
EOF
# The two calls must be able to disagree, or this only tests one direction: a
# fake answering both the same way would pass even if the notice were deleted.
cat > "$HOME_DIR/bin/curl" <<EOF
#!/bin/sh
for a in "\$@"; do
  case "\$a" in
    *healthz*)      printf '%s' "\${RUNNING:-}"; exit 0 ;;
    *api.github.com*) if [ -z "\${ANSWER:-}" ]; then exit 22; fi
                      printf '{\n  "tag_name": "v%s"\n}\n' "\${ANSWER}"; exit 0 ;;
  esac
done
exit 0
EOF
chmod +x "$HOME_DIR/bin/curl"
run_status() {
  ( cd "$HOME_DIR" \
    && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
       ANSWER="${ANSWER:-}" RUNNING="${RUNNING:-}" \
       bash "$CLI" status 2>&1 || true )
}

RUNNING='{"version":"0.20.1"}' ANSWER=0.20.1 out="$(run_status)"
case "$out" in
  *"is available"*) bad "an up-to-date instance is not told to update (got '$out')" ;;
  *) ok "an up-to-date instance is not told to update" ;;
esac

# And the half that must still work: behind, so say so.
RUNNING='{"version":"0.20.0"}' ANSWER=0.20.1 out="$(run_status)"
contains "an instance behind the release is told" "$out" "0.20.1 is available"

# Ahead of the newest release, which a pre-release always is: found on the
# first 2.0.0-rc.1 install, told that 1.17.15 was available.
RUNNING='{"version":"2.0.0-rc.1"}' ANSWER=1.17.15 out="$(run_status)"
case "$out" in
  *"is available"*) bad "an instance ahead of the release is not offered an older one (got '$out')" ;;
  *) ok "an instance ahead of the release is not offered an older one" ;;
esac
RUNNING='{"version":"2.0.0-rc.1"}' ANSWER=2.0.0 out="$(run_status)"
contains "a pre-release is told when its release is out" "$out" "2.0.0 is available"

# The comparison itself, both ways round for every pair.
eval "$(sed -n '/^version_newer() {/,/^}/p' "$CLI")"
newer_cases=(
  "2.0.0 1.17.15"
  "1.10.0 1.9.9"
  "2.0.0 2.0.0-rc.1"
  "2.0.0-rc.2 2.0.0-rc.1"
  "2.0.0-rc.1 1.17.15"
)
for pair in "${newer_cases[@]}"; do
  set -- $pair
  if version_newer "$1" "$2"; then ok "$1 is newer than $2"; else bad "$1 is newer than $2"; fi
  if version_newer "$2" "$1"; then bad "$2 is not newer than $1"; else ok "$2 is not newer than $1"; fi
done
if version_newer 2.0.0 2.0.0; then bad "a version is not newer than itself"; else ok "a version is not newer than itself"; fi

# --- rolling back to a tag is not rolling back -------------------------------
#
# Instances installed before the installer pinned a release recorded the
# literal `latest` as their predecessor. "Going back" to it pulled the tag they
# had just moved to, changed nothing, and reported success — on the one command
# whose whole purpose is undoing a bad update.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=0.20.1
SENTRELLO_PREVIOUS_VERSION=latest
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" rollback --no-backup 2>&1 || true )"
contains "rolling back to a tag is refused, not faked" "$out" "rather than a release"
check    "and nothing was pulled"                      "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# Naming a real one still works.
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" rollback 0.20.0 --no-backup 2>&1 || true )"
contains "a named version still rolls back" "$out" "going back to 0.20.0"

# A version this instance never ran has to be a release, as for update. The
# one it ran before doesn't: it was checked when it was installed, and going
# back to it fetches no release files.
# Run after setup, outside the substitution, so the fakes' records are read
# from the instance that ran.
rollback_from_0_20_1() {
  printf 'SENTRELLO_VERSION=0.20.1\nSENTRELLO_PREVIOUS_VERSION=0.20.0\nCORE_IMAGE=ghcr.io/sentrello/core\n' > "$HOME_DIR/.env"
  ( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
      SUMS=none PULL_EXIT="${PULL_EXIT:-}" bash "$CLI" rollback "$@" --no-backup 2>&1 )
}
setup ""
out="$(rollback_from_0_20_1 0.19.0)"; code=$?
contains "rolling back to a version with no release is refused" "$out" "0.19.0 has no release that can be checked"
check    "and exits non-zero"     "$code" "1"
check    "and nothing was pulled" "$(wc -l < "$PULLED" | tr -d ' ')" "0"

setup ""
out="$(rollback_from_0_20_1)"; code=$?
contains "the recorded previous version rolls back with no release files" "$out" "back on 0.20.0"
check    "and exits zero" "$code" "0"
case "$(cat "$URLS")" in
  *checksums.txt*) bad "and asks for no checksums (got '$(cat "$URLS")')" ;;
  *) ok "and asks for no checksums" ;;
esac

# And with the registry out of reach, the image kept for it is used.
setup ""
out="$(PULL_EXIT=1 rollback_from_0_20_1)"; code=$?
contains "an unreachable registry rolls back to the image already here" "$out" "the copy of 0.20.0 already here is used"
contains "and finishes" "$out" "back on 0.20.0"
check    "and exits zero" "$code" "0"

# Never back across a major release: 1.17 on a 2.0 database starts without
# twelve of its modules, and nothing says so.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=2.0.0
SENTRELLO_PREVIOUS_VERSION=1.17.15
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" rollback --no-backup 2>&1 || true )"
contains "going back across a major is refused" "$out" "older major release"
check    "and nothing was pulled"               "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# A current version that isn't a number can't be compared, so it is refused
# rather than let through. `latest` is what an instance records when its
# release lookup failed, and an app that isn't answering can't say better.
for recorded in latest ""; do
  setup ""
  cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=${recorded}
SENTRELLO_PREVIOUS_VERSION=1.17.15
CORE_IMAGE=ghcr.io/sentrello/core
EOF
  out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
          HEALTH='{"status":"starting"}' bash "$CLI" rollback --no-backup 2>&1 || true )"
  contains "an unknown current version ('${recorded}') refuses a rollback" "$out" "can't tell whether 1.17.15"
  contains "and points at restore"                "$out" "sentrello restore"
  check    "and nothing was pulled"               "$(wc -l < "$PULLED" | tr -d ' ')" "0"
done

# Recorded as `latest`, the running app's own answer settles it.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
SENTRELLO_PREVIOUS_VERSION=2.0.0
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        HEALTH='{"status":"ok","version":"2.1.0"}' bash "$CLI" rollback --no-backup 2>&1 || true )"
contains "the app's version stands in for 'latest'" "$out" "going back to 2.0.0"

# `update <version>` runs migrations, so back across a major it is refused too.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=2.0.0
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" update 1.17.15 --no-backup 2>&1 || true )"
contains "an update back across a major is refused" "$out" "older major release"
contains "and points at restore"                    "$out" "sentrello restore"
check    "and nothing was pulled"                   "$(wc -l < "$PULLED" | tr -d ' ')" "0"

setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        HEALTH='{"status":"starting"}' bash "$CLI" update 1.17.15 --no-backup 2>&1 || true )"
contains "a named update over an unknown version is refused" "$out" "can't tell whether 1.17.15"
check    "and nothing was pulled"                   "$(wc -l < "$PULLED" | tr -d ' ')" "0"
contains "and says how to move forward instead"   "$out" "run sentrello update with no version"

# A broken instance that recorded `latest` and isn't answering still knows
# its version: the one its image carries. Moving forward isn't refused.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        HEALTH='{"status":"starting"}' IMAGE_VERSION=2.1.0 \
        bash "$CLI" update 2.1.1 --no-backup 2>&1 || true )"
contains "the image's version lets a stuck instance move forward" "$out" "updating to 2.1.1"

# And it still refuses going back across a major.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
SENTRELLO_PREVIOUS_VERSION=1.17.15
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        HEALTH='{"status":"starting"}' IMAGE_VERSION=2.0.0 \
        bash "$CLI" rollback --no-backup 2>&1 || true )"
contains "the image's version still refuses an older major" "$out" "older major release"

# An image built without a version says nothing, so that still refuses.
setup ""
cat > "$HOME_DIR/.env" <<EOF
SENTRELLO_VERSION=latest
CORE_IMAGE=ghcr.io/sentrello/core
EOF
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        HEALTH='{"status":"starting"}' IMAGE_VERSION=unknown \
        bash "$CLI" update 2.1.1 --no-backup 2>&1 || true )"
contains "an image built as unknown is still refused" "$out" "can't tell whether 2.1.1"
check    "and nothing was pulled"                   "$(wc -l < "$PULLED" | tr -d ' ')" "0"

# --- the instance you are standing in is the one you act on -------------------
#
# A host can hold more than one — a demo beside the real thing is ordinary.
# Defaulting to /opt/sentrello meant `cd /opt/sentrello-demo && sentrello
# update` updated the other instance and reported success, which on a stopped
# one also started it.
setup ""
OTHER="$HOME_DIR"
setup ""
HERE="$HOME_DIR"
# `SENTRELLO_HOME` unset, standing in HERE: it must choose HERE, not a default.
out="$( cd "$HERE" && PATH="$HERE/bin:$PATH" ANSWER=0.9.9 \
        bash "$CLI" update --no-backup 2>&1 || true )"
contains "an update runs where you are standing" "$out" "updating to 0.9.9"
check    "and pulled from there"                 "$(wc -l < "$HERE/pulled" | tr -d ' ')" "1"
check    "leaving the other instance alone"      "$(wc -l < "$OTHER/pulled" | tr -d ' ')" "0"

echo
echo
echo "sentrello restore"

# --- the most destructive command takes no copy of what it destroys ----------
#
# `update` and `rollback` both refuse to run without a backup. `restore` — the
# one command that empties the database on purpose — took none, so restoring
# last week's dump by mistake threw away everything since with nothing to go
# back to. It is also the likeliest command to be run by somebody already
# panicking.
setup "DATABASE_URL=postgresql://sentrello:pw@postgres:5432/sentrello"
cat > "$HOME_DIR/bin/docker" <<'EOF'
#!/bin/sh
for a in "$@"; do
  case "$a" in
    pg_dump) echo "-- a dump"; exit 0 ;;
  esac
done
exit 0
EOF
chmod +x "$HOME_DIR/bin/docker"
printf -- '-- last week\n' | gzip > "$HOME_DIR/backups/last-week.sql.gz"
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" restore backups/last-week.sql.gz --yes 2>&1 || true )"
check "restore copies the database before replacing it" \
  "$(ls "$HOME_DIR"/backups/sentrello-pre-restore-*.sql.gz 2>/dev/null | wc -l | tr -d ' ')" "1"
contains "and says where that copy is" "$out" "pre-restore"

echo
echo "sentrello backup — the nightly prune, and what it takes with it"

# --- every uploaded file, not only notes' attachments ------------------------
# Receipts, form uploads, logos, product images and the Storage module's files
# each live in their own folder under data/, and the archive beside the dump
# took only `attachments`. A restore brought back every receipt row with no
# receipt behind it. Control files at the top of data/ stay out: putting back
# an old update status or an update request is not restoring a business.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
mkdir -p "$HOME_DIR/data/attachments/org" "$HOME_DIR/data/receipts/org" "$HOME_DIR/data/files/org"
echo a > "$HOME_DIR/data/attachments/org/a.pdf"
echo r > "$HOME_DIR/data/receipts/org/r.jpg"
echo f > "$HOME_DIR/data/files/org/f.docx"
echo t > "$HOME_DIR/data/update-status.json"
( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" backup >/dev/null 2>&1 )
listing="$(tar -tzf "$HOME_DIR"/backups/sentrello-*-files.tar.gz 2>/dev/null | tr '\n' ' ')"
contains "the files archive holds note attachments" "$listing" "attachments/org/a.pdf"
contains "and receipts"                              "$listing" "receipts/org/r.jpg"
contains "and stored documents"                      "$listing" "files/org/f.docx"
case "$listing" in
  *update-status*) bad "and not the control files beside them" ;;
  *) ok "and not the control files beside them" ;;
esac

# The prune exists so the disk does not fill, and it was filling it. Written
# inline for the nightly label, it removed only the `.sql.gz` — so every night's
# `-files.tar.gz` stayed for ever, and on a business using Storage that archive
# is the larger half of the pair. The labelled prune beside it had always taken
# both. Two implementations of one rule, diverged.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
mkdir -p "$HOME_DIR/backups"
for n in $(seq -w 1 16); do
  printf 'dump\n' | gzip > "$HOME_DIR/backups/sentrello-scheduled-202609${n}-030000.sql.gz"
  printf 'files\n' | gzip > "$HOME_DIR/backups/sentrello-scheduled-202609${n}-030000-files.tar.gz"
done
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" backup scheduled 2>&1 )"
# One more of each was just taken, so seventeen went in and fourteen stay.
check "fourteen nightly dumps are kept" \
  "$(ls -1 "$HOME_DIR"/backups/sentrello-scheduled-*.sql.gz 2>/dev/null | wc -l | tr -d ' ')" "14"
# The invariant, rather than a count: not one archive whose dump has gone. A
# count would have to know that the backup just taken has no attachments to
# archive, which is a fact about the fixture and not about the rule.
orphans=0
for f in "$HOME_DIR"/backups/sentrello-scheduled-*-files.tar.gz; do
  [ -e "$f" ] || continue
  [ -f "${f%-files.tar.gz}.sql.gz" ] || orphans=$((orphans + 1))
done
check "no file archive outlives the dump it belongs to" "$orphans" "0"
contains "and it says to keep a copy somewhere else" "$out" "off this machine"

# What the nightly backup did, where the application can see it.
#
# `backups/` is not mounted into the container, so the only channel is a file in
# `data` — the one the update agent already uses. Without it the product cannot
# tell a business whether the backup the documentation promises is happening, and
# the failure is silent by nature: the timer is on the host, its output goes to
# the journal, and the owner of a self-hosted instance is not reading journals.
check "the nightly backup records what it did" \
  "$([ -f "$HOME_DIR/data/backup-status.json" ] && echo yes || echo no)" "yes"
if python3 -c "import json,sys; json.load(open(sys.argv[1]))" \
     "$HOME_DIR/data/backup-status.json" 2>/dev/null; then
  ok "and the file parses"
else
  bad "and the file parses"
fi
check "and says it worked" \
  "$(sed -n 's/.*"state":"\([^"]*\)".*/\1/p' "$HOME_DIR/data/backup-status.json")" "ok"
check "and how many are being kept" \
  "$(sed -n 's/.*"kept":\([0-9]*\).*/\1/p' "$HOME_DIR/data/backup-status.json")" "14"

# Written on failure too, which is the half that matters: a file that only
# appears when things go well is indistinguishable from a timer nobody installed.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
cat > "$HOME_DIR/bin/docker" <<'EOF'
#!/bin/sh
# A dump that fails, the way a full disk or a stopped database makes it fail.
for a in "$@"; do
  [ "$a" = "pg_dump" ] && exit 1
done
exit 0
EOF
chmod +x "$HOME_DIR/bin/docker"
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" backup scheduled 2>&1 || true )"
check "a nightly backup that failed says so where the product can see it" \
  "$(sed -n 's/.*"state":"\([^"]*\)".*/\1/p' "$HOME_DIR/data/backup-status.json" 2>/dev/null)" "failed"

# A backup somebody took themselves is theirs, and the prune must not touch it.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello"
mkdir -p "$HOME_DIR/backups"
printf 'mine\n' | gzip > "$HOME_DIR/backups/sentrello-20260901-120000.sql.gz"
for n in $(seq -w 1 16); do
  printf 'dump\n' | gzip > "$HOME_DIR/backups/sentrello-scheduled-202609${n}-030000.sql.gz"
done
( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" backup scheduled >/dev/null 2>&1 )
check "a backup taken by hand survives the nightly prune" \
  "$([ -f "$HOME_DIR/backups/sentrello-20260901-120000.sql.gz" ] && echo yes || echo no)" "yes"

# --- Storage kept outside data/ ----------------------------------------------
#
# SENTRELLO_FILES_DIR moves Storage's files off data/, usually onto a bigger
# disk mounted into the container, and the files archive only ever read data/.
# A backup held every document's row and none of the documents. The variable is
# a container path, so the folder backed up is the one compose mounts there.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello
SENTRELLO_FILES_DIR=/srv/storage/files"
STORE="$HOME_DIR/bigdisk"
mkdir -p "$STORE/files/org"
echo doc > "$STORE/files/org/contract.pdf"
cat >> "$HOME_DIR/docker-compose.yml" <<'EOF'
    volumes:
      - ./data:/data:Z
      - ./bigdisk:/srv/storage:Z
EOF
( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" backup scheduled >/dev/null 2>&1 )
dump="$(ls "$HOME_DIR"/backups/sentrello-scheduled-*.sql.gz 2>/dev/null | head -1)"
storage="${dump%.sql.gz}-storage.tar.gz"
contains "Storage outside data/ is archived beside the dump" \
  "$(tar -tzf "$storage" 2>/dev/null | tr '\n' ' ')" "org/contract.pdf"

rm -rf "$STORE/files"
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" restore "$dump" --yes --no-backup 2>&1 || true )"
check "and restore puts it back where Storage keeps it" \
  "$(cat "$STORE/files/org/contract.pdf" 2>/dev/null)" "doc"
contains "and says so" "$out" "Storage's files restored"

# Fourteen nights, and every night's Storage archive goes with its dump.
for n in $(seq -w 1 16); do
  printf 'dump\n' | gzip > "$HOME_DIR/backups/sentrello-scheduled-202609${n}-030000.sql.gz"
  printf 'files\n' | gzip > "$HOME_DIR/backups/sentrello-scheduled-202609${n}-030000-storage.tar.gz"
  touch -t "202609${n}0300" "$HOME_DIR"/backups/sentrello-scheduled-202609${n}-030000*
done
( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" backup scheduled >/dev/null 2>&1 )
orphans=0
for f in "$HOME_DIR"/backups/sentrello-scheduled-*-storage.tar.gz; do
  [ -e "$f" ] || continue
  [ -f "${f%-storage.tar.gz}.sql.gz" ] || orphans=$((orphans + 1))
done
check "no Storage archive outlives the dump it belongs to" "$orphans" "0"

# Pointed somewhere nothing on this host is mounted: the backup still runs, and
# says out loud that those files are not in it.
setup "DATABASE_URL=postgres://sentrello:sentrello@postgres:5432/sentrello
SENTRELLO_FILES_DIR=/nowhere/at/all"
out="$( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
        bash "$CLI" backup 2>&1 || true )"
contains "Storage nobody can find is named as missing from the backup" "$out" "not in this backup"
check "and the dump is still taken" \
  "$(ls "$HOME_DIR"/backups/sentrello-*.sql.gz 2>/dev/null | wc -l | tr -d ' ')" "1"

# --- an instance that is there and cannot be read ----------------------------
#
# The secrets file is 600 root:root, so an ordinary user running any of these
# commands on a healthy instance got "no instance found at /opt/sentrello" and
# went looking for something that was right in front of them. Every example in
# the documentation looked broken; the answer was one word, sudo.
if [ "$(id -u)" -ne 0 ]; then
  setup
  chmod 000 "$HOME_DIR/secrets/.env"
  out="$( SENTRELLO_HOME="$HOME_DIR" bash "$CLI" status 2>&1 || true )"
  chmod 600 "$HOME_DIR/secrets/.env"
  contains "an unreadable instance asks for root"    "$out" "needs root"
  contains "and shows the command to run"            "$out" "sudo sentrello status"
  contains "and the path sudo may not have"          "$out" "/usr/local/bin/sentrello"
  case "$out" in
    *"no instance found"*) bad "and does not say the instance is missing" ;;
    *) ok "and does not say the instance is missing" ;;
  esac

  # A directory with nothing in it is still the other message.
  EMPTY="$(mktemp -d)"
  out="$( SENTRELLO_HOME="$EMPTY/nothing-here" bash "$CLI" status 2>&1 || true )"
  contains "and a home with no instance says so" "$out" "no instance found"
  rm -rf "$EMPTY"
else
  ok "an unreadable instance asks for root (skipped: running as root)"
fi

# --- a restore with nobody at the keyboard -----------------------------------
#
# It refuses, which is right — this is the one command that throws away
# everything since the dump. What it also did was let bash print
# "/dev/tty: No such device or address" above its own sentence, because the
# failing redirect came before the one meant to silence it. Somebody restoring
# over ssh read a line of shell noise first, on the worst afternoon to read one.
setup
out="$( SENTRELLO_HOME="$HOME_DIR" bash "$CLI" restore "$HOME_DIR/backups/x.sql.gz" 2>&1 || true )"
contains "a restore with no file says which file"  "$out" "no such file"

printf 'dump\n' | gzip > "$HOME_DIR/backups/restore-me.sql.gz"
out="$( SENTRELLO_HOME="$HOME_DIR" bash "$CLI" restore "$HOME_DIR/backups/restore-me.sql.gz" 2>&1 || true )"
contains "a restore with no terminal asks for --yes" "$out" "re-run with --yes"
case "$out" in
  *"No such device"*) bad "and says nothing about /dev/tty" ;;
  *) ok "and says nothing about /dev/tty" ;;
esac

# --- restart has to pick up an edited env file -------------------------------
#
# "Fix the value in secrets/.env and restart" is the documented remedy for the
# commonest problem a new install has, and `compose restart` reuses the
# environment the containers were created with — so following the
# documentation changed nothing and said nothing about why.
setup
cat > "$HOME_DIR/bin/docker" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$RECORD"
exit 0
EOF
chmod +x "$HOME_DIR/bin/docker"
RECORD="$HOME_DIR/compose-calls" ; : > "$RECORD"
( cd "$HOME_DIR" && RECORD="$RECORD" SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" restart >/dev/null 2>&1 )
contains "restart recreates, so an edited env file takes effect" \
  "$(cat "$RECORD")" "up -d --force-recreate"

# Every file this command writes into data/ is handed to data/'s owner. It runs
# as root from the nightly backup and the update agent, and one root-owned file
# there stops a rootless engine relabelling the volume, so the next start fails.
# Asked of the source, because the tests cannot run as root: every write into
# data/ is followed by own_like_data within three lines.
# A temporary file owned first and then moved into place counts too.
unowned="$(awk '
  /own_like_data / { owned = NR; if (pending && NR - pending <= 3) pending = 0 }
  /mv -f [^ ]+ "?\$dir\// { if (!(owned && NR - owned <= 3)) print $0; next }
  /> *"?(\$dir|data)\// { pending = NR; what = $0 }
  pending && NR - pending > 3 { print what; pending = 0 }
' "$CLI")"
check "every file written into data/ is owned like data/" "$unowned" ""

# A module copied into bundles/ with `sudo cp -r` is owned by root, and under a
# rootless engine one foreign file fails the `:Z` relabel and the container is
# never created. A start hands it back, and leaves a tidy tree alone. Fake
# stat and chown, because neither half can run as root here.
fake_owner() {
  cat > "$HOME_DIR/bin/stat" <<EOF
#!/bin/sh
case "\$2" in %u) echo "\${OWNER_UID:-4242}" ;; *) echo 4343 ;; esac
EOF
  cat > "$HOME_DIR/bin/chown" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$HOME_DIR/chowned"
EOF
  : > "$HOME_DIR/chowned"
  chmod +x "$HOME_DIR/bin/stat" "$HOME_DIR/bin/chown"
}
setup
fake_owner
mkdir -p "$HOME_DIR/bundles/my-module/src"
touch "$HOME_DIR/bundles/my-module/src/index.ts"
( cd "$HOME_DIR" && SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" bash "$CLI" start >/dev/null 2>&1 )
contains "a start hands a foreign-owned module back" "$(cat "$HOME_DIR/chowned")" "-hR 4242:4343 bundles"
: > "$HOME_DIR/chowned"
( cd "$HOME_DIR" && OWNER_UID="$(id -u)" SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" \
  bash "$CLI" start >/dev/null 2>&1 )
check "and leaves bundles alone when nothing in them is foreign" \
  "$(grep -c bundles "$HOME_DIR/chowned")" "0"

printf '%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
