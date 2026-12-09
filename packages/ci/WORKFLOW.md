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

## parallel

`CI.parallel([left(), right()])` runs goals concurrently. Shared prerequisites are
memoized. Filesystem isolation depends on the runner; parallel execution alone
does not create independent workspaces or a security boundary. Multiple failures
remain visible after the branches finish.

[Parallel checks](../../examples/snapshot-fanout) · [Matrix](../../examples/matrix)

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
`CI.matchesCondition(condition, event)` evaluates one against a workflow event,
and `CI.formatCondition(condition)` prints it as the plan does.

[Condition builders](./src/index.ts#symbol=Condition "source")

## runPromise

The CLI runs workflows for you. To run one from your own code, use
`CI.run(workflow, options)` for an Effect or `CI.runPromise(workflow, options)` for
a Promise. Both print `CI.formatPlan(plan)` unless `output: "silent"`.
`CI.planRerun(plan, ["test"])` selects a node and everything that consumes it;
an unknown node fails with `WorkflowPlanError`.

[Run options](./src/index.ts#symbol=RunOptions "source")

[Rerun selection](./src/index.ts#symbol=planRerun "source")
