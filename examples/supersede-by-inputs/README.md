# Keep unaffected checks running after a push

When a new commit lands while CI runs, cancel only the checks whose inputs it
changed. The other checks keep running, and their result counts for the new
commit. On the protected default branch, nothing is cancelled.

Nobody declares the inputs. effect-ci traces every file a check reads (fspy),
and compares those files between the commit the check started on and the new
one.

## The workflow

### Test the default branch every night

[Nightly schedule](./.agents/ci.ts#symbol=schedule "source")

`effect-ci run` runs both checks immediately. To also run them at 03:00 UTC,
deploy this example with `NIGHTLY=1` after pushing its default branch.
The [host](./alchemy.run.ts) registers the export with Cloudflare Workflows.
Omitting `NIGHTLY` preserves any existing schedules; set `schedules: []`
explicitly to remove them.

The [Worker](./src/worker.ts) resolves the default branch when the scheduled
instance starts. Replays reuse that instance’s commit even if the branch moves.
The next scheduled instance checks the new head.

Two checks. `check-a` reads `a/`, `check-b` reads `b/`:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=checkA "source")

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
- A package script in a Vite+ project is superseded the same way: Vite+'s own
  plan of its last cached run predicts what it reads. Vite+ fingerprints a
  task after it ran, so a pass whose inputs changed while it ran would replay
  for the new files: Effect CI clears the Vite+ cache (`vp cache clean`) then.
- A check that reran on the new commit is that commit's result: the next run
  replays it.

## Run it

```sh
node --test examples/supersede-by-inputs/verification/supersede.test.ts
```

The test copies this example into a new Git repository and runs both scenarios
with the real CLI.

## On Cloudflare

Cloudflare runs one Workflow per pushed commit, and each check in its own
Container. A `BranchCoordinator` Durable Object per repository and branch
connects the runs: a new commit on a branch is handed to the run in flight
there, and each check makes the same decision as above.

- A run hands its commit to its branch when it starts. A check in flight sees
  the branch head move within a second. If the new commit changed what the
  check read last time, the check is cancelled (its Container is stopped).
  Otherwise it keeps running, and its result counts for the new commit.
- The new commit's run asks the branch about each check first. A passed check
  whose reads the change didn't touch is reused. A check still running whose
  prediction the change didn't touch is waited for; when it finishes, its real
  reads are checked against the change. Anything else runs here.
- A check in flight tells the branch every 15 seconds that it still runs. A run
  waiting for it stops waiting, and runs the check itself, when the run that
  owns it ended without its result, or after four heartbeats with none.
- `main` (the default branch) never cancels.
- What changed between two commits comes from Artifacts: a walk of both trees,
  `git diff --name-status` without a checkout.

The Worker, with the example's own workflow:

[`src/worker.ts`](./src/worker.ts#symbol=SupersedeWorkflow "source")

A run on the personal account
([`effect-ci-supersede.ericclemmons.workers.dev`](https://effect-ci-supersede.ericclemmons.workers.dev)),
with the same three commits as above (main first, so each check has a trace):

[`data/cloudflare-run.txt`](./data/cloudflare-run.txt "source")

Run it again:

```sh
cd examples/supersede-by-inputs
pnpm exec alchemy deploy --stage supersede-by-inputs --yes   # personal account only
node scripts/cloudflare-proof.ts
```

[`scripts/cloudflare-proof.ts`](./scripts/cloudflare-proof.ts "source")

## On the effect-ci host

The host (`git push` or `effect-ci push`) runs each check of a push in its own
Container. Its Worker never imports the project's workflow: `project workflow`
plans the project with the CLI in a Container (`effect-ci plan --format=json`),
and each check (`check-a`, `check-b`) then starts a Container of its own from
the run's image, checks the commit out, and runs `effect-ci run <check>`. That
command runs traced, so the branch's `BranchCoordinator` supersedes it by
inputs, as above. The default branch never cancels. A passed check whose reads
a new commit left alone is reused.

[Host program](../../apps/effect-ci/src/standalone-program.ts#symbol=standaloneProgram "source")

The host's own program and supersession, on this machine. Each host step runs in
its own Docker container (linux/amd64, the published CLI and its tracer), and the
coordinator is in memory. Same commits as above, and then `main` once more:

```sh
cd examples/supersede-by-inputs
node scripts/host-proof.ts   # needs Docker
```

[`data/host-run.txt`](./data/host-run.txt "source")

- `run1`: commit 2 changed `a/`, so `check-a` was cancelled (exit 130). `check-b`
  kept running and counts for commit 2.
- `run2`: `check-b` waited for `run1`'s and took its result. `check-a` ran.
- `run3` on `main`: `check-b`'s inputs were unchanged since commit 0, so it was
  reused. A commit that landed while `check-a` ran cancelled nothing.

[`scripts/host-proof.ts`](./scripts/host-proof.ts "source")

The same on a deployed host, with plain `git push` (each check runs 60 seconds,
so commit 2 lands while both run):

```sh
node scripts/host-cloudflare-proof.ts <your-host>   # a deployed host and its agent credentials
```

[`data/host-cloudflare-run.txt`](./data/host-cloudflare-run.txt "source")

- `main` (commit 0): both checks ran at once, each in its own Container, and
  recorded what they read.
- `feature` run 1 (commit 1): both checks started at once. Commit 2 changed
  only `a/`: run 1's `check-a` was cancelled (exit 130), and `check-b` ran on
  and counts for commit 2. Run 1 fails only after `check-b` finishes.
- `feature` run 2 (commit 2): `check-b` took run 1's result. `check-a` ran
  again, on `a2`, and passed.

[`scripts/host-cloudflare-proof.ts`](./scripts/host-cloudflare-proof.ts "source")

### From a bench Worker

A bench Worker opts in with `supersede` on `workflowEntrypoint` (or
`RunnerOptions.supersede` on `makeRunner`), exports `BranchCoordinator`, and binds it
as a Durable Object. Its image needs `effect-ci-trace` at
`/usr/local/bin/effect-ci-trace` (in the `effect-ci` npm package, under
`trace/linux-x64/`); without it every check counts as changed.

To send "new commit on branch X" to the run in flight on X, push the commit and
start its run with the branch as the event's ref:

```ts
await workflow.create({
  id: `run-${sha}`,
  params: { repository, revision: sha, event: { type: "push", ref: "refs/heads/X", payload: {} } },
})
```

The new run's first step moves the branch head in X's coordinator
(`supersede:start`); the run in flight sees it there. A run started with
`makeRunner` hands its commit over in `planWorkspaceFanout`, so call it before
`CI.run`, as `workflowEntrypoint` does.

## What this proves, and what it doesn't

Proven: `effect-ci run` on your machine, with commits landing in the checkout it
runs in. It works on macOS and Linux, wherever effect-ci's fspy tracer ships.

Proven on Cloudflare: the runner (`workflowEntrypoint`, each check in its own
Container) on a feature branch: the run above.

Proven locally: the effect-ci host's program (plan in one container, each check
in its own) with the runner's supersession, in Docker: `data/host-run.txt`.

Proven on a deployed host: the same, with `git push` to a feature branch:
`data/host-cloudflare-run.txt`.

Not yet:

- A check the host runs must be exported from the workflow (`effect-ci run`
  selects actions by export name). If one isn't, the host runs the whole
  workflow in one Container, as before.
- On the host, a check runs traced, so the CLI inside it runs its commands
  untraced. Such a check reports no input evidence for the host's signed
  receipts. The branch coordinator's reuse covers it on that branch.
- On Cloudflare, supersession covers checks: actions whose result nothing
  else consumes. A rerun happens in the new commit's run, which repeats its
  own checkout and install.
- A `git push` to the protected branch lands the commit once its checks pass,
  but on the deployed host the push itself stopped streaming after its run
  started and failed minutes later (`data/host-cloudflare-run.txt`). Pushes to
  other branches streamed to the end.
- The branch head is the last commit whose run started. Two runs started out
  of order can move it back; nothing checks ancestry yet.

The data behind the GitHub Actions comparison at the end of this page is in
[`data/github-week.json`](./data/github-week.json): Effect-TS/effect's measured
GitHub week, copied from the effect-replay data.
