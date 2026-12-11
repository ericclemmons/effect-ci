# Supersede checks by inputs

When a new commit lands while CI runs, cancel only the checks whose inputs it
changed. The other checks keep running, and their result counts for the new
commit. On the protected default branch, nothing is cancelled.

Nobody declares the inputs. effect-ci traces every file a check reads (fspy),
and compares those files between the commit the check started on and the new
one.

## The workflow

Two checks. `check-a` reads `a/`, `check-b` reads `b/`:

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts#symbol=checkA "source")

[`check.mjs`](./check.mjs "source")

```mermaid
flowchart LR
  step_checkout["checkout"]
  step_check_a["check-a"]
  step_check_b["check-b"]
  step_checkout --> step_check_a
  step_checkout --> step_check_b
```

## A new commit on a branch

Commit 1 changes both folders. While both checks run, commit 2 changes only
`a/`:

```sh
git switch -c feature
echo two > a/input.txt; echo two > b/input.txt; git commit -qam "commit 1"
CHECK_SECONDS=3 effect-ci run -v &
sleep 1; echo three > a/input.txt; git commit -qam "commit 2"
```

`check-a` read `a/input.txt`, so commit 2 cancels it and it reruns on commit 2.
`check-b` read only `b/`, so it keeps running, once, and passes for commit 2:

[`data/branch-run.txt`](./data/branch-run.txt "source")

Both results are stored by the files they read: the next `effect-ci run`
replays both from the cache.

## A new commit on main

`main` (the default branch) never cancels. Every commit there gets a verdict:
on the host, the [merge queue](../../apps/effect-ci/README.md) runs each one
before it lands. Here `check-a` passes for commit 1, and effect-ci says commit
2 needs its own run, because commit 2 changed a file `check-a` read. `check-b`
counts for both.

[`data/main-run.txt`](./data/main-run.txt "source")

## How it decides

- A running check has no trace for this commit yet. Its last trace (same
  command, same checkout) predicts what it reads.
- A check with no trace yet counts as changed: a new commit cancels it.
- When a kept check finishes, its real reads are checked against the same
  change. If it read a file that the new commit changed, it reruns.
- A check that finished before the new commit isn't rerun by this run. The
  next run replays it when its inputs match.
- Cancelling stops the command and every process it started.

## Run it

```sh
node --test examples/supersede-by-inputs/verification/supersede.test.ts
```

The test copies this example into a new Git repository and runs both scenarios
with the real CLI.

## What this proves, and what it doesn't

Proven: `effect-ci run` on your machine, with commits landing in the checkout it
runs in. It works on macOS and Linux, wherever effect-ci's fspy tracer ships.

Not yet: the host. It starts one Workflow per pushed commit and never cancels
one. Superseding there needs a per-branch coordinator that hands the new commit
to the run in flight, perhaps like the merge queue's Durable Object. The data
behind the docs homepage's comparison is in
[`data/github-week.json`](./data/github-week.json): Effect-TS/effect's measured
GitHub week, copied from the effect-replay data.
