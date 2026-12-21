# CI.workflow

`CI.workflow(id, body)` picks what a run does. Actions own their prerequisites;
the workflow says which goals to reach and in what order. Export it as the
default from `.agents/ci.ts`.

This workflow tests and builds a Worker in parallel, then deploys the build:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts "source")

```console
$ effect-ci plan

CI plan: ci
Environment: development

○ install
  $ npm ci
○ build depends on install
  $ npm run build
○ test depends on install
  $ npm test
○ deploy after build, test
  $ npm run deploy
```

```mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_test["test"]
  step_deploy["deploy"]
  step_install --> step_build
  step_install --> step_test
  step_build -.-> step_deploy
  step_test -.-> step_deploy
```

A solid edge is a dependency: `build` yields `CI.workspace` in its definition. A
dotted edge is order: `deploy` waits for the `CI.all` before it.

## Choose work from the event

The body gets `{ event }` each time the host plans or runs the workflow. It is a
`CI.Event`. `CI.Event.$match` handles every kind, and TypeScript fails when one
is missing:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=release "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {2-7}")

| Kind | When | Extra fields |
| --- | --- | --- |
| `Push` | A push to a branch or tag | `before` |
| `PullRequest` | A pull request opens or updates | `number`, `base`, `action` |
| `MergeQueue` | A commit waiting in a merge queue to land on `base`: GitHub's `merge_group`, or a push to the host's protected branch. Its `ref` is the queue's (`refs/effect-ci/queue/main/<sha>`), never the branch's; once it lands, the branch runs it as a `Push` | `base` |
| `Dispatch` | `effect-ci run` on your machine, or a manual run on the host | |
| `Schedule` | A [nightly run](#nightly-runs) | `cron`, `scheduledTime` |
| `FlagChanged` | A feature flag changed ([`CI.on`](#on)) | `flag`, `enabled`, `environment`, `delivery` |
| `WorkersAlert` | A Cloudflare Workers alert | `worker`, `alert`, `url`, `delivery` |
| `SlackReaction` | A reaction to a Slack message | `reaction`, `user`, `message`, `delivery` |
| `Webhook` | Any other signed POST to the host's events endpoint | `name`, `body`, `delivery` |
| `Other` | Any other provider event, such as `release` | `name` |

`FlagChanged`, `WorkersAlert`, `SlackReaction` and `Webhook` are not about Git:
they run the default branch's landed code with no `ref`.

Every event has `ref` (the branch or tag), `sha` (the commit), `source`,
`comparison` and `raw`, the provider's own event. A local run reads the
branch and commit from Git and sets `dirty` when you have uncommitted changes:

```json
{
  "_tag": "Dispatch",
  "ref": "refs/heads/feature",
  "sha": "27528d02fdd8dcb1ee1980df94bea474da7064f1",
  "dirty": true,
  "source": { "kind": "local", "path": "/Users/you/my-app" },
  "raw": { "provider": "local" }
}
```

A manual run on GitHub is the same `Dispatch` with `raw.provider: "github"`, so
the `Dispatch` case covers both. For a single check, `CI.Event.$is` narrows
the event:

[`.agents/ci.ts`](../../examples/hitl-deploy/.agents/ci.ts "source {6}")

A step reads the same event with `yield* CI.WorkflowEvent`.

[`CI.Event`](./src/event.ts#symbol=Event "source")

## Run actions in order

Actions you yield one after another run in that order. The second starts only
after the first passes:

[`.agents/ci/in-order.ts`](../../examples/workers-deploy/.agents/ci/in-order.ts "source")

```console
$ effect-ci --workflow .agents/ci/in-order.ts plan

CI plan: in-order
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
returns `{ test, build }`. Whatever you yield next waits for all of them, so
the result can gate a deploy:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=deploy "source {2}")

`CI.all` lets every action finish, then fails with every failure. Here `test`
and `build` both fail, and `deploy` never starts:

```console
$ effect-ci run
…
1 test failed
build failed
…
Error [CI_WORKFLOW_FAILED]: 2 actions failed:
  Command failed (1): PATH="$PWD/node_modules/.bin:$PATH" vp run -v --cache 'test'
  Command failed (1): PATH="$PWD/node_modules/.bin:$PATH" vp run -v --cache 'build'
```

Two options change this:

```ts
yield* CI.all(checks, { failFast: true }) // stop the others at the first failure
yield* CI.all(checks, { concurrency: 2 }) // run at most two at a time
```

Shared prerequisites run once, however many actions yield them. Here `test`
and `build` both yield `CI.workspace`, and `npm ci` runs once. To start a
definition's prerequisites together, yield them with `CI.all`:

[Prerequisites in parallel](../../test/fixtures/demo/.agents/ci/actions.ts#symbol=test "source {3}")

A matrix is `CI.all` over a list:

[Matrix](../../examples/matrix/.agents/ci.ts "source")

Concurrent actions are not isolated by default. Whether each gets its own
filesystem depends on the runner.
[Isolated fan-out](../../examples/snapshot-fanout) shows one that does.

## when

An `if` decides at run time, so the plan shows only the branch that was taken.
`CI.when(condition, action())` puts the condition in the plan instead:

[Deploy on main](../../examples/ordered-deploy/.agents/ci.ts "source {6-12}")

```console
$ effect-ci plan
…
○ deploy depends on deploy backend, deploy frontend
  if: (event in [PullRequest, Dispatch] or event in [Push] and ref in [refs/heads/main])
```

`CI.Condition` builds the conditions: `event(...)`, `ref(...)`, `all(...)`,
`any(...)` and `not(...)`. `event(...)` takes tags, such as `"Push"`, or the
name of an `Other` event, such as `"release"`.

## on

`CI.on` gives each event its own handler, like `Effect.catchTags`. A push runs
the checks; a flag going live runs only `announce`, with no checkout:

[`.agents/ci.ts`](../../examples/event-routing/.agents/ci.ts "source")

```console
$ EFFECT_CI_EVENT=flag_changed EFFECT_CI_EVENT_PAYLOAD='{"flag":"new-checkout","enabled":true}' effect-ci run
✓ announce new-checkout
$ EFFECT_CI_EVENT=push effect-ci run
✓ test
```

An event with no handler runs nothing. `CI.ignore` skips one from inside a
handler. On a host, an event with no handler starts no run at all.

## Nightly runs

Export a five-field UTC cron string and the workflow to run on it. The default
workflow yields `nightly` when the event is a `Schedule`:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=schedule "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=nightly "source")

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {7}")

A workflow can `yield*` another workflow, and every exported workflow runs by
name. On your machine, `schedule` does nothing; run the nightly work yourself:

```console
$ effect-ci list
Workflow: ci
Run commands:
  effect-ci run  (whole workflow)
  effect-ci run build
  effect-ci run nightly
  effect-ci run test
$ effect-ci run nightly
…
CI execution summary: nightly
Environment: development

✓ install
✓ build depends on install
✓ test depends on install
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
for a Promise. Both print the plan unless `output: "silent"`.

[Run options](./src/index.ts#symbol=RunOptions "source")
