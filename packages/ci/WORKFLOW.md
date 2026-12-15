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

A solid edge is a dependency: `build` yields `install` in its definition. A
dotted edge is order: `deploy` waits for the `CI.all` before it.

## Choose work from the event

The body gets `{ event }` each time the host plans or runs the workflow. Check
`event.type` and `event.ref` with plain `if`:

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {2,4}")

| Where it runs | `event.type` | `event.ref` |
| --- | --- | --- |
| `effect-ci run` or `effect-ci plan` on your machine | `workflow_dispatch` | none |
| GitHub Actions | `GITHUB_EVENT_NAME` | `GITHUB_REF` |
| A hosted schedule | `schedule` | the branch the host's source resolver returns |

Locally, `event.source` is your project directory, uncommitted changes
included. A step reads the same event with `yield* CI.WorkflowEvent`.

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

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts#symbol=default "source {5,7}")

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
and `build` both yield `install`, and `npm ci` runs once. To start a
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
  if: (event in [pull_request, workflow_dispatch] or event in [push] and ref in [refs/heads/main])
```

`CI.Condition` builds the conditions: `event(...)`, `ref(...)`, `all(...)`,
`any(...)` and `not(...)`.

## Nightly runs

Export a five-field UTC cron string next to the workflow:

[`.agents/ci/nightly.ts`](../../examples/workers-deploy/.agents/ci/nightly.ts "source {5}")

On your machine, `effect-ci run` ignores `schedule` and runs now:

```console
$ effect-ci --workflow .agents/ci/nightly.ts run
…
CI execution summary: nightly
Environment: development

✓ install
✓ build depends on install
✓ test depends on install
```

The export alone starts no timer. The Cloudflare host reads it with
`workflowSchedules` from `@effect-ci/cloudflare/schedule` and runs the workflow
on a [native Workflow schedule](https://developers.cloudflare.com/workflows/build/events-and-parameters/).
Each run gets `event.type === "schedule"` and the revision the host resolves,
usually the default branch's head:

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
