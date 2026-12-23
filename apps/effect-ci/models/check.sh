#!/bin/zsh
# TLA-ts models of the protected default branch (see ../../../docs/adr/2026-12-20-event-conditions-and-protection.md §4).
# Each model must hold; each mutant (a known hole put back) must be caught. `-workers 1` only:
# TLA-ts 0.0.24 fails with more than one worker on these models.
# Usage: zsh check.sh   (from apps/effect-ci/models; about 3 minutes)
set -u
cd ${0:A:h}
mkdir -p out
tla=(node ../node_modules/tla/dist/cli.js)
[[ -e ../node_modules/tla/dist/cli.js ]] || tla=(npx --no-install tla)
failed=0
check() { # check <expect: ok|violated> <model file> [label]
  local out=out/${3:-${2:r:r}}.out
  $tla $2 -workers 1 > $out 2>&1
  local verdict=ok
  grep -q "is violated" $out && verdict=violated
  grep -q "No error has been found" $out || [[ $verdict == violated ]] || verdict=error
  local states=$(grep -oE "[0-9]+ distinct states found" $out | tail -1)
  if [[ $verdict == $1 ]]; then print "✔ ${3:-$2}: $verdict ($states) $(grep -m1 -oE 'Invariant [A-Za-z]+ is violated' $out)"
  else print "✖ ${3:-$2}: expected $1, got $verdict (see $out)"; failed=1; fi
}
mutant() { # mutant <model> <label> <perl substitution>: the model with one fix taken back
  mkdir -p out/mutants
  local file=out/mutants/${1:r:r}-$2.tla.ts
  perl -0pe "$3" $1 | sed 's#"\.\./src/#"../../../src/#' > $file
  cmp -s $1 $file && { print "✖ $2: the substitution changed nothing"; failed=1; return; }
  check violated $file $2
}
check ok gate.tla.ts
check ok queue.tla.ts
check ok receipts.tla.ts
check ok supersede.tla.ts
check ok approval.tla.ts
check ok approval-hold.tla.ts
check ok events.tla.ts
check ok supersede-events.tla.ts
# F1: a refused take-back falls through to a main run (and main runs deploy whether landed or not).
mutant gate.tla.ts F1-fallthrough 's/hostMove\(c, base\);[^\n]*\n  startQueueRun\(c\);/if (!hostMove(c, base)) { pending[c] = null; cred[c] = true; return; }\n  startQueueRun(c);/'
# F1: the take-back returns to `before` even when `before` is itself a raw push the host holds.
mutant gate.tla.ts F1-before 's/const base = trustedBase\(e.before\);/const base = e.before;/'
# F1: host moves remembered by target commit, not by move.
mutant gate.tla.ts F1-target 's/const move = e.before \+ e.after;/const move = moves.find(m => m[1] === e.after) ?? "";/'
# F2: the queue (and a pending raw push) accept any passing run of the commit.
mutant gate.tla.ts F2-any-run 's/if \(queueRun\[c\] === "passed" \|\| landed\[c\]\)/if (queueRun[c] === "passed" || featureRun[c] === "passed" || landed[c])/'
# F3: the schedule runs whatever main's head is.
mutant gate.tla.ts F3-schedule 's/if \(landed\[main\]\) scheduledCred\[main\] = true;/scheduledCred[main] = true;/'
# POST /runs: a main run deploys whether the host landed the commit or not.
mutant gate.tla.ts post-runs 's/const mainRun = \(c: C\) => \{ if \(landed\[c\]\) cred\[c\] = true; \};/const mainRun = (c: C) => { cred[c] = true; };/'
# F1: a raw push that creates main (before all zeros, read as A) passes through ungated.
mutant gate.tla.ts F1-create 's/^const gateCreate = true;/const gateCreate = false;/m'
# F4: the approval runs the rerun's request, whatever the approver saw.
mutant approval.tla.ts F4-by-step 's/const bound = request === shown;/const bound = true;/'
# A step whose kept Container stopped asks again under the same question: the old answer lets it go on.
mutant approval-hold.tla.ts hold-same-question 's/^const newQuestion = true;/const newQuestion = false;/m'
# A quick yes counts though the Container that asked is gone: the step goes on in an empty one.
mutant approval-hold.tla.ts hold-not-looked 's/^const looks = true;/const looks = false;/m'
# A documented gap, not a fix: supersede may cancel with no trace yet or a stale prediction.
mutant supersede.tla.ts supersede-gap 's#// export const cancelOnlyWhenInputsChanged#export const cancelOnlyWhenInputsChanged#'
# Event-driven checks (#702): a retried launch runs its command again (no dedup by launch id).
mutant events.tla.ts launch-dedup 's/if \(lost !== "before" && record === "none"\)/if (lost !== "before")/'
# A restarted Object never reports the launch it lost: the run waits for its step's timeout.
mutant events.tla.ts lost-launch 's/^const recover = true;/const recover = false;/m'
# A restarted Object reports a command its Container still runs as lost (7f23b8e: a host deploy failed main).
mutant events.tla.ts deploy-loses-check 's/^const reattach = true;/const reattach = false;/m'
# A platform fault fails the run instead of launching the check again.
mutant events.tla.ts fault-fails-check 's/^const relaunch = true;/const relaunch = false;/m'
# Push-driven supersession (#704): a failed delivery drops the event and the watcher, for good.
mutant supersede-events.tla.ts deaf-waiter 's/^const retryDelivery = true;/const retryDelivery = false;/m'
# A waiter that reads the attempt before it subscribes misses a finish in between.
mutant supersede-events.tla.ts read-then-subscribe 's/^const subscribeFirst = true;/const subscribeFirst = false;/m'
# A lost command leaves its attempt running until its run's timeout.
mutant supersede-events.tla.ts orphaned-attempt 's/^const recover = true;/const recover = false;/m'
# A documented gap, not a fix: an operator who terminates a run skips "supersede:end".
mutant supersede-events.tla.ts terminate-gap 's/^const terminate = false;/const terminate = true;/m'
exit $failed
