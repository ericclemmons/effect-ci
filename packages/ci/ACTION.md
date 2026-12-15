# CI.action

Use `CI.action(id, construction, options?)` for a named operation that owns its
prerequisites. The returned function is callable from another action or exported
as a CLI target. Shared prerequisites run once per workflow run.

The construction resolves dependencies and returns the function that performs
the work. Returning a workspace carries its revision to dependent actions.
Use `CI.action<Result>` when the result is intentionally another type.

[Example](../../examples/exported-actions/.agents/ci/actions.ts#symbol=check "source")

A direct `effect-ci run check` still resolves checkout because the action owns
that dependency. Ordering only in a default workflow cannot provide this guarantee.

Retries and timeouts belong in the third argument. A rollback action runs after
terminal failure; earlier registered rollback actions unwind in reverse completion
order. Cancellation does not promise that an external side effect was undone.

[Retry and timeout options](./src/index.ts#symbol=WorkflowStepConfig "source")

[Rollback option](./src/index.ts#symbol=ActionOptions "source")

An action depends on what its definition yields, in the order it yields them.
Yield every action it depends on, including gates such as tests before a
publication, and use `CI.all` for prerequisites that can run together. See
[Concurrency](./WORKFLOW.md#concurrency).

[Exports](../../examples/exported-actions) · [Retries](../../examples/retry) ·
[Rollback](../../examples/rollback-compensation) · [Timeouts](../../examples/execution-policy)

## step

`CI.step(id, body, options?)` runs one named, policy-bearing unit inside an
action without making it a reusable target.

[Step](./src/index.ts#symbol=step "source")

## One step at a time across runs

When a host drives several runs for a repository, create one
`CI.makeStepCoordinator()` for that repository and supply it to every
`CI.run` as `coordinator`. A fresh coordinator per invocation cannot
serialize independent runs. Execution fails if a grouped step has no
coordinator. Planning does not acquire a turn.

[A shared host and named step](../../examples/execution-policy/groups.ts "source")

Set `concurrency.group` to a string or an event callback. Group names ignore
case. Resolve dependencies before entering the grouped step. The permit
covers retries and cleanup, not other steps in the workflow.

| When another step owns the group | What happens |
| --- | --- |
| Default (`queue: "single"`) | Replace the pending step and keep the owner running. |
| `queue: "max"` | Up to 100 wait in arrival order; cancel excess arrivals. |
| `cancelInProgress: true` or an event predicate | Replace the pending step and interrupt the owner. Wait for cleanup before starting. Cannot combine with `max`. |
| `skipIfBusy: true` | Return `undefined` and record skipped without changing the queue. Use instead of queue or cancellation. |

Use one waiting policy per group. `CI.StepCanceled` fails a replaced,
canceled or excess run with a `reason`. Interruption is cooperative: a
command already sent to an external system cannot be undone.

The in-memory coordinator is for one process. For live Workers driving
`CI.run`, export the SQLite-backed `StepGroup` Durable Object and pass
`stepCoordinator(namespace, repository)` from `@effect-ci/cloudflare`.
It checks for changes every second. A lost owner blocks the group; there
is no automatic takeover. Independent CLI processes and native Workflow
replays do not share an in-memory coordinator.

## Runtime context

Inside an action, `yield* CI.Attempt` is the one-based attempt number under a
retry policy, `yield* CI.executionMode` is `"plan"` or `"execute"`, and
`yield* CI.forced` says the run skips cache reuse. When a rollback
fails after the original failure, the action fails with `RollbackError`, which
keeps both causes.

[Execution mode and force](./src/index.ts#symbol=executionMode "source")
