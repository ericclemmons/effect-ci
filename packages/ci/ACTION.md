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
[Run actions in parallel](./WORKFLOW.md#run-actions-in-parallel).

[Exports](../../examples/exported-actions) · [Retries](../../examples/retry) ·
[Rollback](../../examples/rollback-compensation) · [Timeouts](../../examples/execution-policy)

## step

`CI.step(id, body, options?)` runs one named, policy-bearing unit inside an
action without making it a reusable target.

[Step](./src/index.ts#symbol=step "source")

## rollback

`.pipe(CI.rollback(undo))` gives a step a step that reverses it. The undo step
runs once if the step fails after its retries, or a later step fails. Earlier
rollbacks unwind in reverse completion order, and the run still reports the
original failure:

[Roll back a deploy](../../examples/rollback-compensation/.agents/ci/actions.ts#symbol=deploy "source")

## One step at a time across runs

`{ concurrency: group }` puts a step in a group. Across runs that share a
coordinator, the group runs one step at a time, first come first served. The
group is a string, or a function of the event. Names ignore case.

`yield* CI.runs(group)` lists the group's steps right now: the running one,
then the waiting ones in arrival order. Each has `id`, `status`, `ref`, `sha`
and `cancel`. Every other policy is code on that list:

[Cancel the earlier deploy](../../examples/execution-policy/groups.ts "source")

| GitHub `concurrency` | Effect CI |
| --- | --- |
| A group, `cancel-in-progress: false` | `yield* deploy` waits its turn |
| `cancel-in-progress: true` | `yield* CI.all(runs.map((run) => run.cancel))` |
| Keep only the latest pending run | `yield* CI.all(runs.filter((run) => run.status === "waiting").map((run) => run.cancel))` |
| Cancel only this branch's earlier runs | `yield* CI.all(runs.filter((run) => run.ref === event.ref).map((run) => run.cancel))` |
| Skip when busy (no GitHub equivalent) | `if (runs.length === 0) { yield* deploy }` |

A canceled step stops cooperatively: it runs its cleanup before the next step
starts, and a command already sent to another system isn't undone. A canceled
or refused step fails with `CI.StepCanceled` and a `reason`. Up to 100 steps
wait; the next is refused with reason `full`.

Reading and deciding aren't atomic. Two runs that arrive together can both see
an empty group, but their grouped steps still run one at a time. Planning
lists an empty group and takes no turn.

The host creates one `CI.makeStepCoordinator()` per repository and passes it to
every `CI.run` as `coordinator`. Execution fails without one. For live Workers,
export the SQLite-backed `StepGroup` Durable Object and pass
`stepCoordinator(namespace, repository)` from `@effect-ci/cloudflare`. It checks
for changes every second. A lost owner blocks the group; there is no automatic
takeover. Independent CLI processes don't share a coordinator.

## Runtime context

Inside an action, `yield* CI.Attempt` is the one-based attempt number under a
retry policy, `yield* CI.executionMode` is `"plan"` or `"execute"`, and
`yield* CI.forced` says the run skips cache reuse. When a rollback
fails after the original failure, the action fails with `RollbackError`, which
keeps both causes.

[Execution mode and force](./src/index.ts#symbol=executionMode "source")
