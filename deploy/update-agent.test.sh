#!/usr/bin/env bash
# Tests for the update agent, run against a fake instance directory and a fake
# `sentrello` command. Nothing here touches a container.
#
#   bash deploy/update-agent.test.sh
#
# The agent takes a version number that originated in an HTTP request and puts
# it on a command line as root, so the case that matters most is the one where
# that string is hostile.
set -uo pipefail

AGENT="$(cd "$(dirname "$0")" && pwd)/update-agent.sh"
PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', wanted '$3')"; fi; }

# A throwaway instance directory plus a `sentrello` that records how it was
# called instead of doing anything.
setup() {
  HOME_DIR="$(mktemp -d)"
  mkdir -p "$HOME_DIR/data" "$HOME_DIR/bin"
  CALLED="$HOME_DIR/called"
  cat > "$HOME_DIR/bin/sentrello" <<EOF
#!/bin/sh
echo "\$@" > "$CALLED"
exit ${1:-0}
EOF
  chmod +x "$HOME_DIR/bin/sentrello"
}

run_agent() {
  SENTRELLO_HOME="$HOME_DIR" PATH="$HOME_DIR/bin:$PATH" bash "$AGENT" >/dev/null 2>&1
  return $?
}

state() { sed -n 's/.*"state":"\([^"]*\)".*/\1/p' "$HOME_DIR/data/update-status.json"; }
message() { sed -n 's/.*"message":"\([^"]*\)".*/\1/p' "$HOME_DIR/data/update-status.json"; }

echo "update agent"

# --- the normal path ---------------------------------------------------------
setup 0
echo "0.2.1" > "$HOME_DIR/data/update-requested"
run_agent
check "a valid version updates"            "$(state)" "done"
check "it passes the version through"      "$(cat "$CALLED" 2>/dev/null)" "update 0.2.1"
check "the request file is cleared"        "$([ -e "$HOME_DIR/data/update-requested" ] && echo yes || echo no)" "no"
# Read by the app while it polls; a half-written or malformed file shows as
# nothing happening on screen at the moment somebody is watching closely.
if python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$HOME_DIR/data/update-status.json" 2>/dev/null; then
  ok "the status file is valid JSON"
else
  bad "the status file is valid JSON"
fi
check "the status names the version"       "$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$HOME_DIR/data/update-status.json")" "0.2.1"

# --- hostile input -----------------------------------------------------------
# This string arrives from a web request. If it ever reaches a shell, the agent
# is a root remote-code-execution hole on every self-hosted instance.
for evil in '0.2.1; touch /tmp/pwned' '$(id)' '0.2.1 --no-backup' 'latest' '../../etc/passwd' '0.2.0-rc1'; do
  setup 0
  printf '%s\n' "$evil" > "$HOME_DIR/data/update-requested"
  run_agent
  check "refused: $evil" "$(state)" "failed"
  check "  ran nothing: $evil" "$([ -e "$CALLED" ] && echo ran || echo no)" "no"
done

# --- the update fails --------------------------------------------------------
setup 1
echo "0.2.1" > "$HOME_DIR/data/update-requested"
run_agent
check "a failed update says so"    "$(state)" "failed"
# Left behind, systemd would restart this the instant the file reappeared, and
# an instance that reboots into a crash loop is worse than one that failed once.
check "and does not retry forever" "$([ -e "$HOME_DIR/data/update-requested" ] && echo yes || echo no)" "no"

# The message a person reads in Settings when an update fails, which for most
# of them is the only account of what happened they will ever get.
#
# `sentrello update` starts the new image and *then* migrates, so a migration
# that fails leaves the new release running without the schema it expects. The
# agent answered that with "the version that was running still is" — a
# reassurance that is false exactly when it matters, and one that talks
# somebody out of the rollback that would fix them. The command already says
# what went wrong and names the way back; pass it through.
setup 0
cat > "$HOME_DIR/bin/sentrello" <<'SH'
#!/bin/sh
echo "error: migrations failed. 0.2.1 is running without the schema it expects, so go back with: sentrello rollback" >&2
exit 1
SH
chmod +x "$HOME_DIR/bin/sentrello"
echo "0.2.1" > "$HOME_DIR/data/update-requested"
run_agent
check "a failed update carries the real reason" "$(message)" \
  "migrations failed. 0.2.1 is running without the schema it expects, so go back with: sentrello rollback"
case "$(cat "$HOME_DIR/data/update-status.json")" in
  *"that was running still is"*)
    bad "and does not promise the old version is still running" ;;
  *) ok "and does not promise the old version is still running" ;;
esac

# A reason is command output landing inside JSON. A stray quote makes the file
# unparseable, which on the Settings screen reads as nothing happening at all.
setup 0
cat > "$HOME_DIR/bin/sentrello" <<'SH'
#!/bin/sh
echo 'error: could not pull "ghcr.io/sentrello/core:0.2.1" \ no such tag' >&2
exit 1
SH
chmod +x "$HOME_DIR/bin/sentrello"
echo "0.2.1" > "$HOME_DIR/data/update-requested"
run_agent
if python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$HOME_DIR/data/update-status.json" 2>/dev/null; then
  ok "a reason with a quote in it still leaves valid JSON"
else
  bad "a reason with a quote in it still leaves valid JSON"
fi

# --- rollback ----------------------------------------------------------------
# Arrives the same way and runs through the same validation, because it is the
# same kind of act: something the app asked for that reaches a root command line.
setup 0
echo "0.2.0" > "$HOME_DIR/data/rollback-requested"
run_agent
check "a rollback request rolls back"      "$(cat "$CALLED" 2>/dev/null)" "rollback 0.2.0"
check "and reports done"                   "$(state)" "done"
check "the request file is cleared"        "$([ -e "$HOME_DIR/data/rollback-requested" ] && echo yes || echo no)" "no"

setup 0
printf '0.2.0; rm -rf /\n' > "$HOME_DIR/data/rollback-requested"
run_agent
check "a hostile rollback version is refused" "$(state)" "failed"
check "  and runs nothing"                    "$([ -e "$CALLED" ] && echo ran || echo no)" "no"

# An update and a rollback both pending is a contradiction. Acting on one and
# leaving the other on disk would run it next, against a version nobody chose.
setup 0
echo "0.3.0" > "$HOME_DIR/data/update-requested"
echo "0.2.0" > "$HOME_DIR/data/rollback-requested"
run_agent
check "update wins over a stale rollback"  "$(cat "$CALLED" 2>/dev/null)" "update 0.3.0"
check "and the rollback is not left queued" "$([ -e "$HOME_DIR/data/rollback-requested" ] && echo yes || echo no)" "no"

# --- the marker --------------------------------------------------------------
setup 0
run_agent
check "no request does nothing"    "$([ -e "$HOME_DIR/data/update-status.json" ] && echo yes || echo no)" "no"

setup 0
SENTRELLO_HOME="$HOME_DIR" bash "$AGENT" --mark >/dev/null 2>&1
check "--mark writes the marker"   "$([ -e "$HOME_DIR/data/update-agent" ] && echo yes || echo no)" "yes"

echo
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
