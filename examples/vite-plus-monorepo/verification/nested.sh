#!/bin/bash
# Can Vite+ trace and cache a task inside a command the host traces? And which inputs does it miss?
# Usage: nested.sh <effect-ci-trace>
tracer=$1; export PATH="$PWD/node_modules/.bin:$PATH"; out=$(mktemp -d)
uname -a; vp --version 2>&1 | head -5
summary() { grep -E "cache hit|not cached|rror|seccomp|fspy|panic" "$1" | head -8; }
reset() { vp cache clean >/dev/null 2>&1; rm -rf packages/*/dist; }
run() { # label, flags for the tracer ("" = no tracer), task
  local label=$1 flags=$2 task=$3 s=$(date +%s%N)
  if [ "$flags" = none ]; then vp run -r "$task" > "$out/log" 2>&1; else "$tracer" $flags "$out/trace.json" vp run -r "$task" > "$out/log" 2>&1; fi
  echo "== $label $task: exit $? in $((($(date +%s%N)-s)/1000000)) ms"; summary "$out/log"
  [ "$flags" = none ] || node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1]));const r=(t.reads??[]).filter(p=>/packages\/[a-z]+\/src\//.test(p));
    console.log("   outer trace: incomplete =",t.incomplete,"| reads",(t.reads??[]).length,"| writes",(t.writes??[]).length,"| package sources seen:",new Set(r.map(p=>p.replace(/.*packages\//,""))).size)' "$out/trace.json"
}
for task in lint build test; do
  [ $task = lint ] && reset
  run "plain, 1st" none $task; run "plain, 2nd" none $task
done
vp run --last-details | head -40
for flags in "" "--end-leftovers"; do
  reset
  for task in lint build test; do run "host trace [$flags], 1st" "$flags" $task; run "host trace [$flags], 2nd" "$flags" $task; done
  echo "-- details of the last run"; vp run --last-details | head -40
done
