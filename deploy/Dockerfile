# The Sentrello image (AGPLv3): the server, the web app and every module.
#
# Built from the root of this repository:
#   docker build -f deploy/Dockerfile -t ghcr.io/sentrello/core:dev .
#
# One image for everybody. Every module ships in it and the platform loads them
# all; there is nothing to download after install. A module somebody writes
# themselves goes in the bundles folder, mounted at /bundles.

# Pinned by digest as well as tag, so the same commit always starts from the
# same bytes. The tag is a copy of oven/bun that mirror-images.yml refreshes
# every week; a digest it moved to would change every image built after it.
FROM ghcr.io/sentrello/bun:1.3.14-slim@sha256:d56a2534ffd262e92c12fd3249d3924d296d97086da773f821d7d0477435ea04 AS base
WORKDIR /srv

FROM base AS deps
# Every workspace manifest, found rather than listed.
#
# Naming each package.json by hand meant adding a package broke the image
# build and nothing said so until release day: bun install --frozen-lockfile
# fails on a workspace the lockfile knows about and the build context does not.
#
# The trade is real — copying the tree means a source change reinstalls
# dependencies, where a hand-written list only reinstalled when a manifest
# changed. A slower build is worth more than a release that fails on a step
# nobody remembered to update.
COPY . ./Sentrello-full
RUN mkdir -p Sentrello \
 && cd Sentrello-full \
 && find . -name node_modules -prune -o -name 'package.json' -print \
      -exec sh -c 'mkdir -p ../Sentrello/$(dirname {}) && cp {} ../Sentrello/{}' \; \
 && cp package.json bun.lock ../Sentrello/ \
 && cd .. && rm -rf Sentrello-full
RUN cd Sentrello && bun install --frozen-lockfile

FROM deps AS build
COPY . ./Sentrello
# The web app, then every module's own screens. The second are built from
# source and committed nowhere, so an image without this step serves modules
# with no screens at all.
RUN cd Sentrello && bun run build:web && bun run build:ui

# The build toolchain does not ship.
#
# vite and drizzle-kit are needed to build the web app and generate migrations,
# and neither runs on the machine an instance lives on — the container starts
# the server directly. Leaving them in was ~900MB of image and a permanent
# audit finding for esbuild's dev server, on a machine that never starts one.
#
# Pruned in its own stage rather than in `runtime`, so a mistake here fails the
# build instead of shipping an image whose node_modules is missing something
# the server needs at startup.
FROM build AS pruned
# The tree is removed first: --production does not prune an existing
# node_modules, it only declines to add to one. Without the rm this step is a
# no-op that looks like it worked.
#
# Then the permissions are made the same everywhere. COPY keeps the modes the
# checkout had, and a checkout's modes come from the umask of whoever cloned
# it: a clone under umask 002 made every file group-writable, and the image
# came out with a different digest from the same commit. Git records only the
# executable bit, so that, and nothing else, is what survives this.
#
# And the times, when SOURCE_DATE_EPOCH is given. rewrite-timestamp only
# clamps: a file newer than the commit gets the commit's time, and a file
# older than it keeps its own. A fresh clone is newer than its commit, so it
# matched; a working tree edited before the commit kept its edit times and
# built a different image.
ARG SOURCE_DATE_EPOCH
RUN cd Sentrello && rm -rf node_modules \
 && bun install --frozen-lockfile --production \
 && chmod -R go-w,a+rX . \
 && if [ -n "$SOURCE_DATE_EPOCH" ]; then \
      find . -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +; \
    fi

FROM base AS runtime
ENV NODE_ENV=production
ENV SENTRELLO_BUNDLES_DIR=/bundles
COPY --from=pruned /srv/Sentrello /srv/Sentrello
# From the pruned tree rather than the build context, so its mode and time
# are the ones that stage set.
COPY --from=pruned --chmod=755 /srv/Sentrello/deploy/docker-entrypoint.sh /usr/local/bin/sentrello-entrypoint
RUN mkdir -p /bundles \
 && chown bun:bun /bundles

# The image knows its own version, so /healthz can report it. Passed as a
# build argument rather than read from a file, because the tag is decided when
# the release is cut and nothing in the source tree knows it.
ARG SENTRELLO_VERSION=unknown
ENV SENTRELLO_VERSION=${SENTRELLO_VERSION}

USER bun
EXPOSE 3000

# Links the platform's packages into any module in /bundles, then runs CMD.
ENTRYPOINT ["/usr/local/bin/sentrello-entrypoint"]
CMD ["bun", "run", "/srv/Sentrello/apps/server/src/index.ts"]
