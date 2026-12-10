# CI.workflow

Use `CI.workflow(id, body)` to select the goals for a run. It returns a workflow
definition; the CLI or `CI.run` executes it. Actions own their prerequisites;
the workflow coordinates them.

[Workflow](../../examples/snapshot-fanout/.cloudflare/ci/workflow.ts#symbol=workflow "source")

## optional

`CI.optional(action())` allows an action's recoverable failure to become a warning.
Required prerequisites still matter. It expects a CI action or step, rather than
an arbitrary Effect. Use it for optional checks without hiding required failures.

[Optional check](../../examples/optional-checks/.cloudflare/ci/workflow.ts#symbol=workflow "source")

## Concurrency

Independent actions run concurrently without extra code. Yield them one after
another; each starts as soon as its own prerequisites are ready:

[Matrix](../../examples/matrix/.cloudflare/ci/workflow.ts "source")

Before executing, the runtime discovers which actions the workflow body and each
action's construction yield. Once a body starts, the actions it will yield start
too. `yield*` still waits for a result, and memoized actions run once.

Discovery runs the workflow body and action constructions in plan mode. It never
runs the handler an action returns, so prerequisites an action yields inside its
handler start when the handler reaches them. Yield prerequisites in the
construction to let them start together:

[Construction](../../test/fixtures/demo/.cloudflare/ci/actions.ts#symbol=test "source")

Discovery stops a body at its first command or approval, or its first read that
plan mode can only approximate (`workspace.changed`, `readFile`, `exists`,
`CI.executionMode`). Actions the body yields after that point start when its
code reaches them, so a branch the body does not take never runs. `CI.Source`
comparisons are real during discovery, so a branch on changed source paths goes
the same way in discovery as in the run. Plain code in the workflow body runs
once during discovery and again during the run.

When one action fails, independent actions that already started finish, and
every distinct failure is reported. A thrown defect interrupts them instead.

Order comes from dependencies. When an action must wait for another, such as a
publication gated on the test suite, yield that action in its construction. The
plan then shows the edge:

[Publication gated on the suite](../../apps/effect-ci/src/demo-program.ts#symbol=demoSuite "source")

`ordered: true` is the escape hatch for an order with no dependency behind it:
the action starts only when the code that yields it reaches it, and the plan
shows `after` its earlier siblings. Actions with a `rollback`, and actions in
`CI.when`, are always ordered.

[Ordered option](./src/index.ts#symbol=ActionOptions "source")

Graphs that only exist at execution time (such as the native Turbo task graph)
are not in the plan. Start those with plain Effect concurrency, for example
`Effect.forEach(actions, (action) => action(), { concurrency: "unbounded" })`.

Filesystem isolation depends on the runner. Concurrent execution alone does not
create independent workspaces or a security boundary.

[Isolated fan-out](../../examples/snapshot-fanout) · [Matrix](../../examples/matrix)

## when

`CI.when(condition, action())` records an inspectable event/ref condition in the
plan and skips the action when execution does not match. Ordinary `if` works for
runtime decisions, including source and output comparisons, but does not put
both branches in the plan.

[Event condition](../../examples/ordered-deploy/.cloudflare/ci/workflow.ts#symbol=workflow "source")

[Conditions](../../examples/conditional-deploy)

## Inspect a plan

Use the existing workflow with `effect-ci plan --format=mermaid` or
`effect-ci plan --format=dot`. No workflow changes or separate planning function
are required.

[Plan visualizations](../cli/README.md#plan-visualizations)

## Condition

`CI.Condition` builds the plan-visible conditions that `CI.when` takes:
`event(...)`, `ref(...)`, `all(...)`, `any(...)` and `not(...)`.

[Condition builders](./src/index.ts#symbol=Condition "source")

## runPromise

The CLI runs workflows for you. To run one from your own code, use
`CI.run(workflow, options)` for an Effect or `CI.runPromise(workflow, options)` for
a Promise. Both print the plan unless `output: "silent"`.

[Run options](./src/index.ts#symbol=RunOptions "source")
