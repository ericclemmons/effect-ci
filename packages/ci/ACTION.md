# CI.action

Use `CI.action(id, construction, options?)` for a named operation that owns its
prerequisites. The returned function is callable from another action or exported
as a CLI target. Shared prerequisites run once per workflow run.

The construction resolves dependencies and returns the function that performs
the work. Returning a workspace carries its revision to dependent actions.
Use `CI.action<Result>` when the result is intentionally another type.

[Example](../../examples/exported-actions/.cloudflare/ci/actions.ts#symbol=check "source")

A direct `effect-ci run check` still resolves checkout because the action owns
that dependency. Ordering only in a default workflow cannot provide this guarantee.

Retries and timeouts belong in the third argument. A rollback action runs after
terminal failure; earlier registered rollback actions unwind in reverse completion
order. Cancellation does not promise that an external side effect was undone.

[Retry and timeout options](./src/index.ts#symbol=WorkflowStepConfig "source")

[Rollback option](./src/index.ts#symbol=ActionOptions "source")

Actions start early, concurrently with their siblings, when nothing they yield
depends on them. Pass `{ ordered: true }` to an action with an external side
effect, such as a deploy, so it starts only when the code that yields it
reaches it. See [Concurrency](./WORKFLOW.md#concurrency).

[Exports](../../examples/exported-actions) · [Retries](../../examples/retry) ·
[Rollback](../../examples/rollback-compensation) · [Timeouts](../../examples/execution-policy)

## step

`CI.step(id, body, options?)` runs one named, policy-bearing unit inside an
action without making it a reusable target.

[Step](./src/index.ts#symbol=step "source")

## Runtime context

Inside an action, `yield* CI.Attempt` is the one-based attempt number under a
retry policy, `yield* CI.executionMode` is `"plan"` or `"execute"`, and
`yield* CI.forced` says the run skips cache reuse. When a rollback
fails after the original failure, the action fails with `RollbackError`, which
keeps both causes.

[Execution mode and force](./src/index.ts#symbol=executionMode "source")
