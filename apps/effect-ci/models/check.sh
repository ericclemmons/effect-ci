#!/bin/zsh
# TLA-ts models of what a run survives: lost events, restarted Objects, Containers that stop. What the host decides is in ../domain.
# Each model must hold; each mutant (a known hole put back) must be caught. `-workers 1` only:
# TLA-ts 0.0.24 fails with more than one worker on these models.
# Usage: zsh check.sh   (from apps/effect-ci/models; about a minute)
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
check ok approval-hold.tla.ts
check ok events.tla.ts
check ok supersede-events.tla.ts
# A quick yes counts though the Container that asked is gone: the step goes on in an empty one.
mutant approval-hold.tla.ts hold-not-looked 's/^const looks = true;/const looks = false;/m'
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
