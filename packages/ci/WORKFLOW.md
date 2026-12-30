# CI.on

`CI.on({ ... })` picks what a run does for each event. Actions own their
prerequisites; each handler says which goals to reach and in what order. Export
it as the default from `.agents/ci.ts`.

This workflow checks a Worker on every push. On `main` it also deploys the
build, then checks the live Worker:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts "source")

```console
$ effect-ci plan

CI plan: my-worker
Environment: development

▸ Push to main
○ install
  $ npm ci
○ build depends on install
  $ npm run build
○ deploy depends on build
  secrets: CLOUDFLARE_API_TOKEN
  $ npm run deploy
○ lint depends on install
  $ npm run lint
○ test depends on install
  $ npm test
○ smoke depends on deploy after lint, test
  $ npm run smoke

▸ Push to another branch
○ install
  $ npm ci
○ build depends on install
  $ npm run build
○ lint depends on install
  $ npm run lint
○ test depends on install
  $ npm test

▸ Pull request
  same as Push to another branch

▸ Merge queue
  same as Push to another branch

▸ Schedule
  same as Push to another branch
```

The push to `main`, as a graph:

```mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_deploy["deploy"]
  step_lint["lint"]
  step_test["test"]
  step_smoke["smoke"]
  step_install --> step_build
  step_build --> step_deploy
  step_install --> step_lint
  step_install --> step_test
  step_deploy --> step_smoke
  step_lint -.-> step_smoke
  step_test -.-> step_smoke
```

A solid edge is a dependency: `build` yields `CI.workspace` in its definition. A
dotted edge is order: `smoke`, and the deploy it asks for, wait for the `CI.all` before it.

## Choose work from the event

Several events can share a handler, like `Effect.catchTag`:

```ts
export default CI.on(["Push", "MergeQueue"], checks)
```

Or each event gets its own, like `Effect.catchTags`:

```ts
export default CI.on({
  MergeQueue: checks,
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : Effect.void,
})
```

A handler is a step or any other effect, a workflow, or a function of the event
that returns one. Each key is a `CI.Event` tag, and a function gets that event,
narrowed to its kind. An event with no handler runs nothing; on a host, it
starts no run at all.

The run's name is the project's: the `name` in its `package.json`.

`CI.workflow(id, body)` names a workflow that a handler yields, here `release`:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=release "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {3}")

### How main lands

A push to the host's `main` lands at once, and its checks run after it. `main` can be red then, and `git push` still exits 0: put a
deploy after the checks. The host still refuses to delete `main`, to force-push it, and a commit that conflicts with it: `main` is [protected](#protect-a-branch).

```
remote: effect-ci: landing 084a210 on main (ab8e2db): its checks run once it landed
remote: effect-ci: ✓ main → 084a210 (0.2 s)
remote: effect-ci: × test: failed (exit 1), src/index.js changed
remote: effect-ci: main stays at 084a210: this landed, and its checks failed
```

#### Hand a failed check to an agent

[`.agents/ci.ts`](../../examples/node-npm/.agents/ci/agent-on-red.ts#symbol=main "source {2}")

`Effect.tapError` asks, and the run stays red, so `deploy` never starts. `Effect.catch` would let it go on.
The step reads which checks failed from `EFFECT_CI_FAILURE`, though each ran in its own Container:

[`.agents/ci.ts`](../../examples/node-npm/.agents/ci/agent-on-red.ts#symbol=askAgent "source {3-5}")

`run` is the run's page, and `lines` what the failed command printed. Make the step outside the handler, and don't look at the error
there. A red fix asks again: the script that calls your agent sets the limit.

#### Protect a branch

```ts
export default CI.on(["Push"], checks).pipe(CI.provide(CI.protect({ branches: ["staging"] })))
```

Nobody deletes or force-pushes `staging` then, and a commit that conflicts with it is refused. Its checks still run after a push
landed, red or green. `main` is protected without a line, and so is each branch with a merge queue.

| A push to | Delete, force-push, conflict | Red checks |
| --- | --- | --- |
| `main`, or a branch in `CI.protect` | refused | it landed |
| A branch in `CI.mergeQueue` | refused | refused |
| Any other branch | taken | it is stored |

#### Merge queue

`CI.mergeQueue()` lets only what passed on `main`:

[`.agents/ci.ts`](../../examples/node-npm/.agents/ci/merge-queue.ts#symbol=queue "source")

[`.agents/ci.ts`](../../examples/node-npm/.agents/ci/merge-queue.ts#symbol=default "source {4-5}")

| `CI.mergeQueue({ … })` | Default | |
| --- | --- | --- |
| `branches` | the default branch | Each has a line of its own. Give several layers for different settings: the last one that names a branch counts |
| `concurrency` | `8` | How many are checked at once, each on top of those ahead. With `1`, each waits until the one ahead landed |
| `afterFailure` | `"continue"` | Those behind a failure are checked again without it. `"stop"` refuses them too |

The `ci.ts` that `main` is at decides, for every branch, not the one you push: for `CI.protect` too. The order, one run for each commit and how
commits are joined can't be changed.

To remove the queue, push twice: first without `CI.mergeQueue`, then without the `MergeQueue` handler. One commit that does both is
refused: the queue still checks it, and finds nothing to run.

A run in the queue that reaches no step fails, and nothing lands:

```
nothing was checked, so nothing lands: ci.ts runs no step in the merge queue. Add your checks there: CI.on(["Push", "MergeQueue"], checks)
deploy: skipped, only on main
```

| Kind | When | Extra fields |
| --- | --- | --- |
| `Push` | A push to a branch or tag, or a plain `effect-ci run` of your branch | `before` |
| `PullRequest` | A pull request opens or updates | `number`, `base`, `action` |
| `MergeQueue` | A commit waiting in a merge queue to land on `base`: GitHub's `merge_group`, or a push to a branch with a [`CI.mergeQueue`](#merge-queue). Its `ref` is the queue's (`refs/effect-ci/queue/main/<sha>`), never the branch's; once it lands, the branch runs it as a `Push` | `base` |
| `Dispatch` | A manual run: GitHub's `workflow_dispatch`, or `EFFECT_CI_EVENT=workflow_dispatch effect-ci run` | |
| `Schedule` | A [nightly run](#nightly-runs) | `cron`, `scheduledTime` |
| `FlagChanged` | A feature flag changed ([`CI.on`](#on)) | `flag`, `enabled`, `environment`, `delivery` |
| `WorkersAlert` | A Cloudflare Workers alert | `worker`, `alert`, `url`, `delivery` |
| `SlackReaction` | A reaction to a Slack message | `reaction`, `user`, `message`, `delivery` |
| `Webhook` | Any other signed POST to the host's events endpoint | `name`, `body`, `delivery` |
| `Other` | Any other provider event, such as `release` | `name` |

`FlagChanged`, `WorkersAlert`, `SlackReaction` and `Webhook` are not pushes:
they run the default branch's landed code with no `ref`.

Every event has `ref` (the branch or tag), `sha` (the commit), `source`,
`comparison` and `raw`, the provider's own event. A plain `effect-ci run` is a
`Push` of your branch: it reads the branch and commit from Git and sets `dirty`
when you have uncommitted changes:

```json
{
  "_tag": "Push",
  "ref": "refs/heads/feature",
  "branch": "feature",
  "sha": "27528d02fdd8dcb1ee1980df94bea474da7064f1",
  "dirty": true,
  "source": { "kind": "local", "path": "/Users/you/my-app" },
  "raw": { "provider": "local" }
}
```

`raw.provider` tells a local push (`"local"`, with no `raw.name`) from one on
GitHub or the host. A workflow that deploys only by hand handles `Dispatch`
alone:

[`.agents/ci.ts`](../../examples/hitl-deploy/.agents/ci.ts "source {6}")

A step reads the same event with `yield* CI.WorkflowEvent`. Each field it reads is one of its
inputs: a step that reads `ref` runs again on another branch, and one that reads nothing is reused
on all of them.

Commands and `process.env` don't have the event. A command that needs the branch or the commit
asks for it:

```ts
yield* CI.env("GITHUB_REF")
yield* workspace.exec("./release.sh")
```

[`CI.Event`](./src/event.ts#symbol=Event "source")

## Run actions in order

Actions you yield one after another run in that order. The second starts only
after the first passes:

[`.agents/ci/in-order.ts`](../../examples/workers-deploy/.agents/ci/in-order.ts "source")

```console
$ effect-ci --workflow .agents/ci/in-order.ts plan

CI plan: my-worker
Environment: development

○ install
  $ npm ci
○ test depends on install
  $ npm test
○ build depends on install after test
  $ npm run build
```

## Run actions in parallel

`CI.all([...])` starts every action at once and returns their results in the
same order. A record works too: `CI.all({ test: test(), build: build() })`
returns `{ test, build }`. Whole workflows work as well: `CI.all([checks, release])`
runs a step both ask for once. Whatever you yield next waits for all of them, so
the result can gate a deploy:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=release "source {2}")

`CI.all` lets every action finish, then fails with every failure. Here `lint`
and `test` both fail, and `deploy` never starts:

```console
$ effect-ci run
…
lint failed
1 test failed
…
Error [CI_WORKFLOW_FAILED]: 2 steps failed:
  Command failed (1): PATH="$PWD/node_modules/.bin:$PATH" vp run -v --cache 'lint'
  Command failed (1): PATH="$PWD/node_modules/.bin:$PATH" vp run -v --cache 'test'
```

To deploy more than one build, give each deploy its own build and list the deploys
in the workflow. On a host each then gets its own Container:
[Deploy two environments](../../examples/workers-deploy/README.md#deploy-two-environments).

Actions that one action uses share its folder, and so do actions made while the
workflow runs. On a host they take turns, each with the actions it uses. If an
unrelated action changed a file that the next one needs, the run fails and names
both. Four things it doesn't notice:

- Leftovers: `dist` may still hold files of an earlier build. Let each build empty it.
- Files a build generates into `node_modules`.
- A file from your repository that an unrelated action changed.
- Files outside the project, like `/tmp`, and commands started together inside one
  action, like `a & b`.

Start a server in the command that needs it (`node server.js & npm test`): as an
action of its own it never ends, so the run fails after ten silent minutes.

On your own machine every action shares one folder, and they run at the same time.
Deploy one at a time there.

Two options change this:

```ts
yield* CI.all(checks, { failFast: true }) // stop the others at the first failure
yield* CI.all(checks, { concurrency: 2 }) // run at most two at a time
```

Shared prerequisites run once, however many actions yield them. Here `lint`,
`test` and `build` all yield `CI.workspace`, and `npm ci` runs once. To start a
definition's prerequisites together, yield them with `CI.all`:

[Prerequisites in parallel](../../test/fixtures/demo/.agents/ci/actions.ts#symbol=test "source {3}")

A matrix is `CI.all` over a list:

[Matrix](../../examples/matrix/.agents/ci.ts "source")

Concurrent actions are not isolated by default. Whether each gets its own
filesystem depends on the runner.
[Isolated fan-out](../../examples/snapshot-fanout) shows one that does.

## when

The plan of an `if` shows what each event runs, not why.
`deploy.pipe(CI.when(condition))` puts the condition in the plan too:

[Deploy on main](../../examples/ordered-deploy/.agents/ci.ts "source {6}")

```console
$ effect-ci plan
▸ Push to main
…
○ deploy depends on deploy backend, deploy frontend
  if: ref in [refs/heads/main]
```

`CI.Condition` builds the conditions: `event(...)`, `ref(...)`, `all(...)`,
`any(...)` and `not(...)`. `event(...)` takes tags, such as `"Push"`, or the
name of an `Other` event, such as `"release"`.

## on

A handler needs no checkout. A push runs the checks; a flag going live runs
only `announce`, with no checkout:

[`.agents/ci.ts`](../../examples/event-routing/.agents/ci.ts "source")

```console
$ EFFECT_CI_EVENT=flag_changed EFFECT_CI_EVENT_PAYLOAD='{"flag":"new-checkout","enabled":true}' effect-ci run
🚩 new-checkout is live
✓ announce new-checkout
$ EFFECT_CI_EVENT=push effect-ci run
✓ test
```

`Effect.void` skips an event from inside its handler, as `FlagChanged` does when
a flag is turned off.

## Nightly runs

Export a five-field UTC cron string and the workflow to run on it. The
`Schedule` handler yields `nightly`:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=schedule "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=nightly "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {7}")

A workflow can `yield*` another workflow, and every exported workflow runs by
name. On your machine, `schedule` does nothing; run the nightly work yourself:

```console
$ effect-ci list
Workflow: my-worker
Run commands:
  effect-ci run  (whole workflow)
  effect-ci run build
  effect-ci run lint
  effect-ci run nightly
  effect-ci run test
$ effect-ci run nightly
…
✓ passed in <…> s                                               ran 3 · reused 1
```

On the [Effect CI host](../../apps/effect-ci/README.md), the export is the
whole setup. Each push to the default branch re-reads `.agents/ci.ts` as text,
without running it, and arms one alarm per repository. Removing the export
disarms it. The value must be a string literal. At each tick, the host runs the
default branch's head, and the workflow gets this event:

```json
{
  "_tag": "Schedule",
  "ref": "refs/heads/main",
  "sha": "27528d02fdd8dcb1ee1980df94bea474da7064f1",
  "cron": "0 3 * * *",
  "scheduledTime": 1797390000000,
  "raw": { "provider": "cloudflare", "name": "schedule", "payload": { "cron": "0 3 * * *", "scheduledTime": 1797390000000 } }
}
```

A retried alarm doesn't start a second run for the same tick. A Worker you
build yourself maps the export to a native Workflow schedule with
`workflowSchedules` from `@effect-ci/cloudflare/schedule`:

[Nightly checks on Cloudflare](../../examples/supersede-by-inputs#test-the-default-branch-every-night)

## optional

`CI.optional(action())` turns an action's failure into a warning. Its
prerequisites are still required, so a failed install still fails the run:

[Optional check](../../examples/optional-checks/.agents/ci.ts#symbol=default "source")

## runPromise

The CLI runs workflows for you. To run one from your own code, use
`CI.run(workflow, options)` for an Effect or `CI.runPromise(workflow, options)`
for a Promise. Both print the plan unless `output: "silent"`. Without an
`event`, the run is a local `Push`, as a plain `effect-ci run` is.

[Run options](./src/index.ts#symbol=RunOptions "source")
