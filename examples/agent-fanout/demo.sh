#!/usr/bin/env bash
# One-shot reproducible demo: fresh starter app -> setup -> fan-out -> cleanup.
#   ./demo.sh [N=10] [mode=queue|octopus] [parallelism=4]
# Uses examples/vite-react-cloudflare from this checkout (or STARTER_REF from git).
# KEEP=1 keeps the temp dir.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(git -C "$HERE" rev-parse --show-toplevel)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/agent-fanout.XXXXXX")
[ -n "${KEEP:-}" ] || trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/app"
if [ -d "$ROOT/examples/vite-react-cloudflare" ]; then
  cp -R "$ROOT/examples/vite-react-cloudflare/." "$TMP/app/"
else
  git -C "$ROOT" archive "${STARTER_REF:-origin/main}" examples/vite-react-cloudflare |
    tar -x -C "$TMP/app" --strip-components=2
fi
cd "$TMP/app"
git init -q -b main && git add -A && git commit -qm "feat: Create the app"
pnpm install --frozen-lockfile --silent >/dev/null
"$HERE/setup.sh" . >/dev/null
"$HERE/fanout.sh" . "${1:-10}" "${2:-queue}" "${3:-4}"
