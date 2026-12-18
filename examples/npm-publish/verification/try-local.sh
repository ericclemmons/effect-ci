#!/usr/bin/env bash
# Run this example against a local Verdaccio with npm's stage routes in front,
# so nothing reaches npmjs.com. Open the printed 2FA link to approve.
#
#   examples/npm-publish/verification/try-local.sh
set -euo pipefail

example="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$work"' EXIT

cat > "$work/config.yaml" <<EOF
storage: $work/storage
auth: { htpasswd: { file: $work/htpasswd } }
uplinks: {}
packages: { '**': { access: \$all, publish: \$authenticated } }
log: { type: stdout, format: pretty, level: warn }
EOF
npx --yes verdaccio@7 --config "$work/config.yaml" --listen 4873 > "$work/verdaccio.log" 2>&1 &
node "$example/verification/stage-registry.mjs" 4874 http://localhost:4873 > "$work/stage.log" 2>&1 &
until curl -sf http://localhost:4873/-/ping > /dev/null && curl -sf http://localhost:4874/-/ping > /dev/null; do sleep 0.5; done

# Two accounts: a publish-only CI token, and you, the maintainer who approves.
token() {
  curl -sf -X PUT -H 'content-type: application/json' -d "{\"name\":\"$1\",\"password\":\"local-$1\"}" \
    "http://localhost:4873/-/user/org.couchdb.user:$1" | node -p 'JSON.parse(require("fs").readFileSync(0)).token'
}
ci_token="$(token ci-bot)"
printf 'registry=http://localhost:4874/\n//localhost:4874/:_authToken=%s\n' "$(token maintainer)" > "$work/maintainer.npmrc"

# A copy of the example whose CI token config points at the local registry.
mkdir "$work/greet"
cp -R "$example/.agents" "$example/src" "$example/test" "$example/scripts" "$example/package.json" "$example/.gitignore" "$work/greet/"
ln -s "$example/node_modules" "$work/greet/node_modules"
printf '//localhost:4874/:_authToken=${NPM_TOKEN}\n' > "$work/greet/ci.npmrc"
git -C "$work/greet" init -q && git -C "$work/greet" add -A && git -C "$work/greet" commit -qm "feat: greet"

cd "$work/greet"
NPM_TOKEN="$ci_token" EFFECT_CI_ENV=NPM_TOKEN \
  npm_config_registry=http://localhost:4874/ npm_config_userconfig="$work/maintainer.npmrc" \
  effect-ci run "$@"
npm view @acme/greet versions --registry http://localhost:4873
