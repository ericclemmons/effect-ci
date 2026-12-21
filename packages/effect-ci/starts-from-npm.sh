#!/bin/sh
# starts-from-npm.sh <tarball>: installs the package the way a check's Container does
# (standaloneSetup in apps/effect-ci/src/standalone-program.ts), then runs a workflow with it.
# npm exited 0 on a package it had left half empty (0.1.190), so this runs the CLI, not just the install.
# On a Mac, run it in a node:24 Container: some npm wrappers relink your own commands.
set -eu
prefix=$(mktemp -d) project=$(mktemp -d)
export npm_config_prefix="$prefix" PATH="$prefix/bin:$PATH"
install() { npm install --global --no-fund --no-audit --loglevel=error "$@"; }
install "$1"
effect-ci --version --format=text
install esbuild@0.28.2 miniflare@5.20260930.0-alpha
cd "$project"
git init --quiet
mkdir .agents
echo '{ "name": "small", "private": true, "type": "module" }' > package.json
cat > .agents/ci.ts <<'TS'
import * as CI from "@effect-ci/ci"

export const hello = CI.step("hello", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return yield* workspace.exec("echo it-ran > ran.txt")
})

export default CI.on({ Push: () => hello })
TS
git add . && git -c user.name=test -c user.email=test@example.invalid commit --quiet -m "Small workflow"
effect-ci run --format=text
grep -q it-ran ran.txt
# Setup's code loads too.
for chunk in "$prefix"/lib/node_modules/effect-ci/dist/chunks/infrastructure*.js; do node "$chunk"; done
echo "effect-ci starts from npm"
