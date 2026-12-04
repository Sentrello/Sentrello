#!/usr/bin/env bash
# Build every optional module into a bundle, into out/.
#
#   bash scripts/build-bundles.sh 0.42.3
#
# This used to live inside .github/workflows/release.yml and nowhere else,
# which meant a release could only be cut by GitHub. When Actions stopped —
# a spending limit, an outage, a repository being moved — there was no second
# way to produce the artefact, and the steps existed only as YAML nobody could
# run.
#
# So it is a script, and the workflow calls it. One copy: what CI does and
# what a person can do on a laptop are the same lines, and neither can drift
# from the other.
#
# A bundle is *source*. The host links its own @sentrello packages in and runs
# it with its own Bun, which is why the core version is written into each
# package.json rather than the bundle being compiled against anything.
set -euo pipefail

VERSION="${1:-}"
[ -n "$VERSION" ] || { echo "usage: build-bundles.sh <version>   e.g. 0.42.3" >&2; exit 2; }

cd "$(dirname "$0")/.."
rm -rf out && mkdir -p out

for pkg in packages/modules/*/; do
  name="$(basename "$pkg")"
  [ -f "$pkg/package.json" ] || continue
  id="${name#mod-}"

  stage="$(mktemp -d)/$id"
  mkdir -p "$stage"
  cp -R "$pkg/src" "$pkg/package.json" "$stage/"

  # The core this bundle was built beside, written in rather than maintained
  # by hand. A bundle built against a core that has an export the running one
  # does not simply throws on import; the host compares this and says which
  # version is needed instead of failing with an error naming neither.
  #
  # devDependencies go with it. They are build and test tools, a bundle is
  # neither built nor tested on a customer's server, and leaving them in also
  # broke the build: a workspace dependency spelled `workspace:*` cannot
  # resolve outside the workspace.
  # bun, not node. This repository pins bun and nothing else installs node,
  # so the build died with "node: command not found" the first time it ran
  # anywhere but a GitHub-hosted runner — which had node preinstalled and was
  # hiding the dependency.
  bun -e '
    const f = Bun.argv[1];
    const pkg = await Bun.file(f).json();
    pkg.sentrelloCore = Bun.argv[2];
    delete pkg.devDependencies;
    await Bun.write(f, `${JSON.stringify(pkg, null, 2)}\n`);
  ' "$stage/package.json" "$VERSION"

  [ -d "$pkg/drizzle" ] && cp -R "$pkg/drizzle" "$stage/"
  # Files a module serves itself. Docs ships the maths and diagram libraries so
  # a customer's readers are never sent to a CDN, and without this the bundle
  # arrives without them and every page carrying an equation fetches a 404.
  # That is the 0.1.6 failure exactly: green build, wrong artefact.
  [ -d "$pkg/assets" ] && cp -R "$pkg/assets" "$stage/"
  # The built screens only, never their source.
  if [ -f "$pkg/ui/index.js" ]; then
    mkdir -p "$stage/ui"
    cp "$pkg/ui/index.js" "$stage/ui/"
    [ -f "$pkg/ui/index.css" ] && cp "$pkg/ui/index.css" "$stage/ui/"
  fi
  find "$stage" -name '*.test.ts' -delete

  # A module's own npm dependencies, vendored in. The entrypoint links the
  # host's @sentrello packages and nothing else, so anything from npm would
  # fail to import on a customer's server — the whole module dark, with a
  # resolution error nobody outside the container ever sees. Installed here
  # rather than there because a customer's instance must not need a registry
  # to start.
  if [ -s "$stage/package.json" ] && \
     bun --print 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).dependencies ? 1 : 0' "$stage/package.json" | grep -q 1; then
    (cd "$stage" && bun install --production --no-save --ignore-scripts >/dev/null 2>&1) \
      || { echo "could not vendor dependencies for $id" >&2; exit 1; }
    echo "  vendored dependencies for $id"
  fi

  tar -czf "out/$id.tar.gz" -C "$(dirname "$stage")" "$id"
  echo "built $id.tar.gz"
done

ls -la out/
