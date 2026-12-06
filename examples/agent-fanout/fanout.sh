#!/usr/bin/env bash
# Agent fan-out: N "agents" each work in their own git worktree, make a trivial
# change, and run the project's `effect-ci run lint` with a signing key. Their branches land on
# main, then a fresh "CI" checkout of main runs lint with only the public key and
# reports whether it reused an agent's signed evidence (◆) or ran lint itself (✓).
#
#   ./fanout.sh <app-dir> [N=10] [mode=queue|octopus] [parallelism=4]
#
# queue:   each agent rebases onto the latest main, lints, then fast-forwards main
#          (a merge queue). main always equals some agent's linted tree.
# octopus: every agent branches from the same base and lints in parallel; all
#          branches are merged at the end. The merged tree matches no agent's tree.
#
# <app-dir> must be a git repo on `main` prepared with ./setup.sh.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd); APP=$(cd "$1" && pwd); N=${2:-10}; MODE=${3:-queue}; P=${4:-4}
WT="$APP/../$(basename "$APP")-agents"
KEYS="$APP/.effect-ci/keys"
export EFFECT_CI_CHECK_PUBLIC_KEY="$(cat "$KEYS/public.pem")"
PRIVATE="$(cat "$KEYS/private.pem")"
# Humans see the terminal UI; agents get JSON. Force the terminal UI here.
human() { env -u AI_AGENT -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CODEX_SANDBOX "$@"; }
mkdir -p "$WT"
cd "$APP"
git switch -q main
BASE=$(git rev-parse HEAD)

agent() { # agent <i>: create worktree, make a change, commit
  local i=$1 dir="$WT/agent-$1"
  git -C "$APP" worktree add -q -B "agent/$i" "$dir" "${2:-$BASE}"
  (cd "$dir" && pnpm install --prefer-offline --frozen-lockfile --silent >/dev/null
   mkdir -p src/agents
   printf 'export const agent%s = "agent %s was here";\n' "$i" "$i" > "src/agents/agent-$i.ts"
   git add -A && git commit -qm "feat: agent $i touches src/agents/agent-$i.ts")
}

lint_as_agent() { # writer: runs lint and signs what Vite+ saw it read
  (cd "$WT/agent-$1" && EFFECT_CI_CHECK_PRIVATE_KEY="$PRIVATE" human pnpm exec effect-ci run lint >"$WT/agent-$1.log" 2>&1) \
    && echo "agent $1: lint ✓ (signed)" || echo "agent $1: lint FAILED (see $WT/agent-$1.log)"
}

start=$(date +%s)
if [ "$MODE" = queue ]; then
  for i in $(seq 1 "$N"); do
    agent "$i" "$(git -C "$APP" rev-parse main)"   # = rebase onto latest main
    lint_as_agent "$i"
    git -C "$APP" merge -q --ff-only "agent/$i"
  done
else
  export -f agent lint_as_agent human; export APP WT BASE PRIVATE
  seq 1 "$N" | xargs -P "$P" -I{} bash -c 'agent {} && lint_as_agent {}'
  git -C "$APP" merge -q --no-edit $(seq -f 'agent/%g' 1 "$N")
fi
echo "agents done in $(( $(date +%s) - start ))s; main is $(git -C "$APP" rev-parse --short main)"
echo "signed records: $(git -C "$APP" notes --ref=effect-ci-inputs list | while read -r _ o; do git -C "$APP" notes --ref=effect-ci-inputs show "$o"; done | node -e 'let s=0;for(const l of require("fs").readFileSync(0,"utf8").split("\n"))if(l.trim())s+=JSON.parse(l).length;console.log(s)') (adapter keeps the newest 20 per check)"

# CI: a clean checkout of main with a cold Vite+ cache and only the public key.
rm -rf "$WT/ci"
git -C "$APP" worktree add -q --detach "$WT/ci" main
cd "$WT/ci" && pnpm install --prefer-offline --frozen-lockfile --silent >/dev/null
echo "\$ effect-ci run lint   # CI on main $(git rev-parse --short HEAD)"
human pnpm exec effect-ci run lint 2>&1 | sed -n '/CI execution summary/,$p'
node "$HERE/why-not-reused.mjs" "$WT/ci" | head -3; echo "…"
