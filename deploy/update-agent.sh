#!/usr/bin/env bash
# The host side of one-click updates.
#
# The app cannot update itself: it runs inside the container being replaced.
# The obvious shortcut is to give the app the Docker socket and let it run
# compose directly, and it is the wrong one — socket access is root on the
# machine, so any flaw in a public form endpoint becomes a whole-host
# compromise on every self-hosted instance. A business runs this on the same
# box as everything else it owns.
#
# So the app only ever asks. It writes a version number into a file in its own
# data directory; systemd notices the file appear and starts this, which runs
# the same `sentrello update` a person would type, and writes back what
# happened for the Settings screen to read.
#
# Everything arriving from the app is treated as untrusted input, because it
# is: it originates in an HTTP request.
set -euo pipefail

SENTRELLO_HOME="${SENTRELLO_HOME:-/opt/sentrello}"
DATA="$SENTRELLO_HOME/data"
REQUEST="$DATA/update-requested"
ROLLBACK="$DATA/rollback-requested"
STATUS="$DATA/update-status.json"
MARKER="$DATA/update-agent"
LOG="$SENTRELLO_HOME/update.log"
# Written by root, in a directory a business hands to whoever it hires next.
# It carries the full output of every update, so it is not a file every local
# account should be able to read.
touch "$LOG" 2>/dev/null && chmod 600 "$LOG" 2>/dev/null || true

# The app runs as a non-root user inside the container and reads these files
# through a bind mount, so anything written here has to stay readable by it.
own_like_data() {
  local f="$1"
  chown "$(stat -c %u "$DATA"):$(stat -c %g "$DATA")" "$f" 2>/dev/null || true
  chmod 644 "$f"
}

# Written atomically. The app polls this every few seconds while an update is
# running, and reading a half-written file would show it garbage at exactly the
# moment somebody is watching closely.
#
# Messages mostly come from `sentrello` itself, because a person reading the
# Settings screen needs the real reason rather than a category. That means
# command output lands inside JSON, so it is stripped of the two characters
# that would make the file unparseable — and an unparseable status file reads
# as "nothing is happening" at the moment somebody is watching closely.
status() {
  local state="$1" message="$2" version="${3:-}" tmp
  message="$(printf '%s' "$message" | tr -d '"\\' | tr -d '\n')"
  tmp="$(mktemp "$DATA/.update-status.XXXXXX")"
  printf '{"state":"%s","message":"%s","version":"%s","at":"%s"}\n' \
    "$state" "$message" "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp"
  own_like_data "$tmp"
  mv -f "$tmp" "$STATUS"
}

# `--mark` says the agent is installed, which is what lets the Settings screen
# offer a button instead of instructions. Written at boot by the marker unit
# and removed when that unit stops, so disabling the agent stops the app
# promising something nothing will pick up.
if [ "${1:-}" = "--mark" ]; then
  mkdir -p "$DATA"
  : > "$MARKER"
  own_like_data "$MARKER"
  exit 0
fi

# The line `sentrello` failed on, which is always the most useful sentence
# anybody is going to get: it distinguishes a pull that failed before anything
# changed from a migration that failed after the new version was already
# running. Empty when the command said nothing shaped like an error, and the
# callers each have their own fallback for that.
reason_from() {
  printf '%s\n' "$1" \
    | sed 's/\x1b\[[0-9;]*m//g' \
    | grep -m1 '^error: ' | sed 's/^error: //' || true
}

# Update or rollback. Both arrive the same way and do the same kind of work, so
# they share this — and sharing it means neither can be left out of the
# validation below.
if [ -f "$REQUEST" ]; then
  action=update
  source_file="$REQUEST"
elif [ -f "$ROLLBACK" ]; then
  action=rollback
  source_file="$ROLLBACK"
else
  exit 0
fi

requested="$(head -c 64 "$source_file" | tr -d '[:space:]')"

# Removed before the work starts, not after. If this dies partway — and updates
# are exactly the thing that dies partway — a request left on disk would have
# systemd start it again the moment the file reappears, and an instance that
# reboots into a crash loop is far worse than one that failed once and said so.
#
# Both are cleared, not just the one being acted on: a rollback queued behind a
# failed update would otherwise run against a version nobody chose.
rm -f "$REQUEST" "$ROLLBACK"

if ! printf '%s' "$requested" | grep -qE '^[0-9]+(\.[0-9]+)*$'; then
  # This string came from an HTTP request and is about to reach a command
  # line. Digits and dots or nothing.
  status failed "That version number was not valid, so nothing was changed."
  exit 1
fi

if [ "$action" = rollback ]; then
  status running "Going back to ${requested}. This takes a minute or two." "$requested"
else
  status running "Updating to ${requested}. This takes a minute or two." "$requested"
fi

{
  echo
  echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) ${action} to ${requested} requested from Settings"
} >> "$LOG"

# `sentrello` takes its own backup first for both of these and refuses to go on
# without one, so there is nothing to add here.
SENTRELLO="$(command -v sentrello || echo "$SENTRELLO_HOME/sentrello")"
if [ ! -x "$SENTRELLO" ]; then
  status failed "The update command is missing on this server." "$requested"
  exit 1
fi

if out="$("$SENTRELLO" "$action" "$requested" 2>&1)"; then
  printf '%s\n' "$out" >> "$LOG"
  # The app container has just been replaced, so the process that reads this
  # is not the one that requested it. That is fine — the state lives in the
  # file, which is why it is a file.
  if [ "$action" = rollback ]; then
    status "done" "Went back to ${requested}." "$requested"
  else
    status "done" "Updated to ${requested}." "$requested"
  fi
else
  printf '%s\n' "$out" >> "$LOG"
  # Not a fixed sentence, because there is no fixed truth to tell. `sentrello
  # update` starts the new image before it migrates, so a failure can leave
  # either the old version running untouched or the new one running without
  # its schema — and the command knows which, while this does not. It used to
  # answer both with "the version that was running still is", which is a
  # reassurance that is false exactly when it matters and talks somebody out
  # of the rollback that would fix them.
  reason="$(reason_from "$out")"
  status failed \
    "${reason:-The ${action} did not finish. Check what this instance is running with: sentrello status. A backup was taken before it started, and update.log on the server has the detail.}" \
    "$requested"
  exit 1
fi
