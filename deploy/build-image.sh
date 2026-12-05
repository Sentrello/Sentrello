#!/usr/bin/env bash
# Build the Sentrello image, from a machine or from a workflow.
#
#   bash deploy/build-image.sh 2.0.0            # build for this machine, no push
#   bash deploy/build-image.sh 2.0.0 --push     # both architectures, to ghcr.io
#
# A script rather than only workflow steps, so that a release can be cut from
# a machine when CI is down or out of minutes. "Copy the steps out of the
# workflow by hand" is not a second way: it is how an image gets built from the
# wrong branch, or without the version stamped into it. One command, one set of
# arguments, whichever side it is run from.
#
# The checkout has to be AT the tag being released. An image labelled 0.26.4
# once carried commits pushed after 0.26.4 was cut, because the checkout took
# the default branch. The version it reports on /healthz is the first question
# of every support conversation, and it named a release it was not built from.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTEXT="$(cd "$HERE/.." && pwd)"
IMAGE="${SENTRELLO_IMAGE:-ghcr.io/sentrello/core}"

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die()  { red "error: $*"; exit 1; }

[ $# -ge 1 ] || die "usage: $0 <version> [--push]"
VERSION="$1"; shift || true
PUSH=""
[ "${1:-}" = "--push" ] && PUSH=1

# A version, not a tag. `v0.42.2` here would produce `core:v0.42.2`, which is
# not what the installer asks for and not what any existing tag looks like.
case "$VERSION" in
  v*) die "give the version without the v: ${VERSION#v}" ;;
  *[!0-9.]*|"") die "'$VERSION' is not a version" ;;
esac

# The checkout has to be AT the tag. A build from a working copy that happens to be
# on main produces an image that is not the release it claims to be, and
# nothing downstream can tell.
#
# Asked as "is this tag on this commit", not "what is this commit's tag".
#
# `git describe --exact-match` answers with one tag and a commit may carry
# several. v0.43.0 and v0.43.1 sit on the same core commit — the second was
# cut because something outside the core failed, and nothing in the core
# changed between them — so describe answered v0.43.0 and the guard refused a
# build that was exactly right. Only ambiguous when nothing changed, which is
# precisely when nobody is looking for ambiguity.
if ! git -C "$CONTEXT" tag --points-at HEAD 2>/dev/null \
  | grep -qx "v$VERSION"; then
  core_ref="$(git -C "$CONTEXT" tag --points-at HEAD 2>/dev/null | paste -sd, -)"
  dirty="$(git -C "$CONTEXT" status --porcelain | wc -l | tr -d ' ')"
  die "this checkout is at ${core_ref:-no tag}${dirty:+ with $dirty uncommitted changes}, not v$VERSION"
fi
info "checkout at v$VERSION"

# Both architectures on a push: the server an instance runs on may be either, and the
# installer picks by architecture without them having to know. A local build
# loads one image into the daemon instead, because a multi-platform build
# cannot be loaded and a build nobody can run is not worth waiting for.
#
# `SENTRELLO_PLATFORMS` overrides the list, because the arm64 half is built
# under QEMU emulation and a small machine cannot emulate another architecture
# and stay alive: it once took eighteen minutes and the box stopped answering
# ssh.
#
# Narrowing it is a decision about who can install Sentrello, not a build
# setting, so it is never silent — an image pushed without arm64 leaves every
# arm64 instance's `sentrello update` with nothing to pull.
PLATFORMS="${SENTRELLO_PLATFORMS:-linux/amd64,linux/arm64}"
if [ -n "$PUSH" ] && [ "$PLATFORMS" != "linux/amd64,linux/arm64" ]; then
  printf '\033[31m%s\033[0m\n' \
    "  WARNING: building $PLATFORMS only. An architecture left out here cannot"
  printf '\033[31m%s\033[0m\n' \
    "  install or update this release at all."
fi
#
# Dated from the commit, files and all, so the same checkout builds the same
# bytes as the release workflow does and a rebuild can be compared by digest.
export SOURCE_DATE_EPOCH="$(git -C "$CONTEXT" log -1 --format=%ct)"
if [ -n "$PUSH" ]; then
  out=(--platform "$PLATFORMS"
       --output type=image,push=true,rewrite-timestamp=true
       --tag "$IMAGE:$VERSION" --tag "$IMAGE:latest")
else
  out=(--output type=docker,rewrite-timestamp=true --tag "$IMAGE:$VERSION")
  info "local build, one architecture, not pushed"
fi

# Set by the workflow to type=gha, which only works inside Actions.
cache=()
[ -n "${BUILD_CACHE_FROM:-}" ] && cache+=(--cache-from "$BUILD_CACHE_FROM")
[ -n "${BUILD_CACHE_TO:-}" ]   && cache+=(--cache-to "$BUILD_CACHE_TO")

# `${cache[@]+...}` rather than `"${cache[@]}"`: under `set -u` the bash that
# ships with macOS treats an empty array's expansion as an unbound variable and
# stops. The bash on a runner does not, so a local build was the only place
# this failed — which is precisely the build this script exists to make work.
docker buildx build "$CONTEXT" \
  --file "$CONTEXT/deploy/Dockerfile" \
  --build-arg "SENTRELLO_VERSION=$VERSION" \
  "${out[@]}" ${cache[@]+"${cache[@]}"}

info "$IMAGE:$VERSION"

# The stamp, read back out of the image rather than trusted because the build
# argument was passed. A Dockerfile that stopped consuming it would ship an
# image telling every instance its version is "unknown", on /healthz, in
# /api/_source and on the dashboard's health panel — which looks like a broken
# instance and makes "which version are you on" unanswerable during an
# incident. Only checkable on a local build; a pushed manifest has no daemon
# copy to inspect.
if [ -z "$PUSH" ]; then
  stamped="$(docker image inspect "$IMAGE:$VERSION" \
    --format '{{range .Config.Env}}{{println .}}{{end}}' \
    | sed -n 's/^SENTRELLO_VERSION=//p')"
  [ "$stamped" = "$VERSION" ] \
    || die "the image says its version is '${stamped:-nothing}'"
  info "stamped $stamped"
fi
