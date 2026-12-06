#!/usr/bin/env bash
# Prepare a Vite+ app (e.g. examples/vite-react-cloudflare) for the agent fan-out:
# a ci.ts whose lint is a reusable CI.check and a local ed25519 signing key
# (gitignored). effect-ci 0.1.3+ wires signed input evidence from env vars.
#   ./setup.sh <app-dir>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); APP=$(cd "$1" && pwd)
cd "$APP"
[ -d .git ] || { git init -q -b main && git add -A && git commit -qm "feat: Create the app"; }
cp -R "$HERE/overlay/.cloudflare" .
# Optional: EFFECT_CI_PACKAGE overrides the npm version, e.g. a local .tgz from `pnpm pack`
# (committed into the app, so every agent worktree resolves the same file).
PACKAGE=${EFFECT_CI_PACKAGE:-effect-ci@^0.1.3}
if [ -f "$PACKAGE" ]; then mkdir -p vendor && cp "$PACKAGE" vendor/effect-ci.tgz && PACKAGE=file:vendor/effect-ci.tgz; fi
pnpm add -D "$PACKAGE" effect@^4.1.2 >/dev/null
# Lint must go through `vp run --cache` so Vite+ traces what it reads.
node -e 'const f="package.json",p=JSON.parse(require("fs").readFileSync(f));p.scripts.lint="vp lint --deny-warnings";require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")'
grep -qx '.effect-ci/' .gitignore 2>/dev/null || echo '.effect-ci/' >> .gitignore
mkdir -p .effect-ci/keys
[ -f .effect-ci/keys/private.pem ] || {
  openssl genpkey -algorithm ed25519 -out .effect-ci/keys/private.pem 2>/dev/null
  openssl pkey -in .effect-ci/keys/private.pem -pubout -out .effect-ci/keys/public.pem
}
git add -A && git commit -qm "ci: Reusable signed lint for agents"
echo "ready: $(pnpm exec effect-ci list --format=text 2>/dev/null | head -1 || true)"
