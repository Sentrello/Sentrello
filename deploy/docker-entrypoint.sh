#!/bin/sh
# Prepares modules somebody added to the bundles folder, then starts the host.
#
# A module written outside this repository is a directory with a package.json
# and a src/index.ts, copied into $SENTRELLO_BUNDLES_DIR on the server. The host
# finds it by walking that directory, so nothing here writes into the image —
# only into the mounted folder, which belongs to the instance and is writable
# whatever uid the container runs as.
#
# Each module gets its own node_modules/@sentrello links so its imports of the
# platform's packages resolve: Bun follows the real path, not the mount, so a
# module sitting outside /srv cannot otherwise see /srv/Sentrello/node_modules.
set -eu

BUNDLES_DIR="${SENTRELLO_BUNDLES_DIR:-/bundles}"
CORE="/srv/Sentrello"

if [ -d "$BUNDLES_DIR" ]; then
  for bundle in "$BUNDLES_DIR"/*; do
    [ -d "$bundle" ] || continue
    name="$(basename "$bundle")"

    if mkdir -p "$bundle/node_modules/@sentrello" 2>/dev/null; then
      for p in module-sdk auth db email jobs; do
        [ -d "$CORE/packages/$p" ] && \
          ln -sfn "$CORE/packages/$p" "$bundle/node_modules/@sentrello/$p"
      done
      echo "[entrypoint] prepared module: $name"
    else
      echo "[entrypoint] WARNING: $BUNDLES_DIR is not writable; $name will not load"
    fi
  done
fi

exec "$@"
