# CI.workflow

Use `CI.workflow(id, body)` to select the goals for a run. It returns a workflow
definition; the CLI or `CI.run` executes it. Actions own their prerequisites;
the workflow coordinates them.

[Workflow](../../examples/snapshot-fanout/.agents/ci.ts#symbol=workflow "source")

## Choose work from the event

`CI.workflow` passes `{ event }` to the callback each time the host plans or
runs the workflow. Check `event.type` and `event.ref` to select work. The host
decides when to start a run. A step can read the same event with
`yield* CI.WorkflowEvent`.

Locally, `effect-ci run` and `effect-ci plan` pass a `workflow_dispatch` event
whose `source` is the project directory, uncommitted changes included. Under
GitHub Actions, the CLI passes `GITHUB_EVENT_NAME` and the parsed
`GITHUB_EVENT_PATH` payload.

[Test a pull request or a push to main](../../examples/node-version/.agents/ci.ts#symbol=workflow "source")

## Nightly runs

Export a five-field UTC cron string alongside your workflow. The local CLI
runs immediately. The Cloudflare host registers it with `workflowSchedules`
from `@effect-ci/cloudflare/schedule` and supplies a `scheduled` source resolver
to `workflowEntrypoint`. The export alone does not start a timer.

[Nightly checks](../../examples/supersede-by-inputs#test-the-default-branch-every-night)

The host uses [native Workflow schedules](https://developers.cloudflare.com/workflows/build/events-and-parameters/).
For these runs `event.type` is `schedule`, `event.payload` contains `cron` and
`scheduledTime` (Unix milliseconds), and `event.revision` pins the checkout.

## optional

`CI.optional(action())` allows an action's recoverable failure to become a warning.
Required prerequisites still matter. It expects a CI action or step, rather than
an arbitrary Effect. Use it for optional checks without hiding required failures.

[Optional check](../../examples/optional-checks/.agents/ci.ts#symbol=workflow "source")

## Concurrency

Actions you yield one after another run in that order. The second starts only
after the first succeeds, and never starts if the first fails. The plan shows
the order as `after`:

```ts
export default CI.workflow("ci", function* () {
  yield* lint()
  return yield* deploy() // ○ deploy depends on build after lint
})
```

To run actions in parallel, use `CI.all([...], { concurrency: "unbounded" })`.
The plan shows them as siblings, and whatever you yield next runs after all of
them. `CI.all` is `Effect.all`, so projects that import `effect` can use
`Effect.all` or `Effect.forEach` the same way:

[Matrix](../../examples/matrix/.agents/ci.ts "source")

Without `concurrency`, `CI.all` runs its actions in order, like sequential
`yield*`.

What an action's definition yields is a dependency. Shared prerequisites run
once, however many actions yield them. Yield independent prerequisites with
`CI.all` to let them start together:

[Construction](../../test/fixtures/demo/.agents/ci/actions.ts#symbol=test "source")

When one action in `CI.all` fails, the others are interrupted and the workflow
fails with that error. To let every branch finish and report every failure,
use `Effect.validate` from `effect`:

```ts
yield* Effect.validate([lint(), test()], (action) => action, {
  concurrency: "unbounded",
  discard: true,
})
```

When an action must wait for another, such as a publication gated on the test
suite, yield that action in its definition. The plan then shows the edge:

[Publication gated on the suite](../../apps/effect-ci/src/demo-program.ts#symbol=demoSuite "source")

Graphs that only exist at execution time (such as the native Turbo task graph)
are not in the plan. Start those the same way, for example
`CI.all(actions.map((action) => action()), { concurrency: "unbounded" })`.

Filesystem isolation depends on the runner. Concurrent execution alone does not
create independent workspaces or a security boundary.

[Isolated fan-out](../../examples/snapshot-fanout) · [Matrix](../../examples/matrix)

## when

`CI.when(condition, action())` records an inspectable event/ref condition in the
plan and skips the action when execution does not match. Ordinary `if` works for
runtime decisions, including source and output comparisons, but does not put
both branches in the plan.

[Event condition](../../examples/ordered-deploy/.agents/ci.ts#symbol=workflow "source")

[Conditions](../../examples/conditional-deploy)

## Inspect a plan

Use the existing workflow with `effect-ci plan --format=mermaid` or
`effect-ci plan --format=dot`. No workflow changes or separate planning function
are required.

[Plan without running](../cli/README.md#plan-without-running)

## Condition

`CI.Condition` builds the plan-visible conditions that `CI.when` takes:
`event(...)`, `ref(...)`, `all(...)`, `any(...)` and `not(...)`.

[Condition builders](./src/index.ts#symbol=Condition "source")

## runPromise

The CLI runs workflows for you. To run one from your own code, use
`CI.run(workflow, options)` for an Effect or `CI.runPromise(workflow, options)` for
a Promise. Both print the plan unless `output: "silent"`.

[Run options](./src/index.ts#symbol=RunOptions "source")
