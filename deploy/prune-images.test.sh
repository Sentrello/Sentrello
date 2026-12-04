#!/usr/bin/env bash
# Tests for the updater's image retention, against a fake container engine.
# Nothing here pulls, removes or contacts anything real.
#
#   bash deploy/prune-images.test.sh
#
# deploy/installer-files.test.ts greps the installer for shapes that have gone
# wrong before. It cannot check what this function *decides*, and the decision
# is the whole job: keep the version running and the one rollback would reach
# for, remove the rest, and touch no other repository. Removing the wrong image
# makes `sentrello rollback` need the network at the moment an instance is
# least likely to have it.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PASS=0
FAIL=0
ok()   { PASS=$((PASS+1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; }
info() { printf '  %s\n' "$*"; }

# The function under test, lifted out of the installer so the rest of it — which
# reads .env and talks to the network — does not run.
eval "$(sed -n '/^prune_old_core_images() {$/,/^}$/p' "$HERE/sentrello")"
[ -n "$(type -t prune_old_core_images)" ] \
  || { echo "could not extract prune_old_core_images from deploy/sentrello"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# A fake engine: `images` prints the tags it was given, `rmi` records the call.
make_engine() {
  cat > "$WORK/engine" <<EOF
#!/usr/bin/env bash
case "\$1" in
  images) printf '%s\n' $1 ;;
  rmi)    printf '%s\n' "\$2" >> "$WORK/removed" ;;
  *)      exit 1 ;;
esac
EOF
  chmod +x "$WORK/engine"
  : > "$WORK/removed"
  # Read by the extracted function, which shellcheck cannot see.
  # shellcheck disable=SC2034
  ENGINE="$WORK/engine"
  # shellcheck disable=SC2034
  CORE_IMAGE="ghcr.io/sentrello/core"
}

removed() { tr '\n' ' ' < "$WORK/removed"; }

# --- the case that prompted this -------------------------------------------
# Seventeen releases on disk, one running. 0.30.0 is up, 0.29.0 is what
# rollback would reach for.
make_engine "0.30.0 0.29.0 0.28.1 0.28.0 0.27.14 0.27.1"
prune_old_core_images 0.30.0 0.29.0 >/dev/null
got="$(removed)"
case "$got" in
  *0.28.1*) ok "removes a superseded release" ;;
  *) bad "did not remove 0.28.1 — removed: $got" ;;
esac
case "$got" in
  *0.30.0*) bad "removed the running version" ;;
  *) ok "keeps the version now running" ;;
esac
case "$got" in
  *0.29.0*) bad "removed the rollback target — rollback would need the network" ;;
  *) ok "keeps the rollback target" ;;
esac

# --- nothing to do ----------------------------------------------------------
make_engine "0.30.0 0.29.0"
prune_old_core_images 0.30.0 0.29.0 >/dev/null
[ -s "$WORK/removed" ] && bad "removed something when only the two keepers existed" \
  || ok "removes nothing when only the keepers are present"

# --- a first update, with no predecessor ------------------------------------
# PREVIOUS is empty on an instance updating for the first time. An empty string
# must not match a real tag and delete it.
make_engine "0.30.0 0.29.0"
prune_old_core_images 0.30.0 "" >/dev/null
case "$(removed)" in
  *0.29.0*) ok "with no rollback target, older releases still go" ;;
  *) bad "kept 0.29.0 with an empty rollback target — removed: $(removed)" ;;
esac

# --- dangling images --------------------------------------------------------
make_engine "0.30.0 <none>"
prune_old_core_images 0.30.0 0.29.0 >/dev/null
case "$(removed)" in
  *"<none>"*) bad "tried to remove by the literal tag <none>" ;;
  *) ok "leaves dangling images to a real prune" ;;
esac

# --- only this repository ---------------------------------------------------
# The engine is asked for one repository by name; postgres and anything else
# the operator runs must never appear in the list to begin with.
grep -q 'images --format .*"\$repo"' "$HERE/sentrello" \
  && ok "asks the engine for the core repository only" \
  || bad "the image list is not scoped to \$repo — other repositories are at risk"

# --- it cannot fail an update ----------------------------------------------
grep -q 'prune_old_core_images "\$TARGET" "\$PREVIOUS" || true' "$HERE/sentrello" \
  && ok "cleanup cannot turn a successful update into a failed one" \
  || bad "the call is not guarded with || true"

# --- and it runs after the new version is known good ------------------------
line_prune="$(grep -n 'prune_old_core_images "\$TARGET"' "$HERE/sentrello" | cut -d: -f1)"
line_healthy="$(grep -n 'wait_healthy || die' "$HERE/sentrello" | head -1 | cut -d: -f1)"
if [ -n "$line_prune" ] && [ -n "$line_healthy" ] && [ "$line_prune" -gt "$line_healthy" ]; then
  ok "prunes only after the new version answers"
else
  bad "prune runs before wait_healthy — an older image is still the way back"
fi

printf '\n  %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
