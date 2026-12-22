# CI.step

Use `CI.step(id, body)` for a named operation that owns its
prerequisites. The step is an Effect: yield it from another step or a workflow,
or export it as a CLI target. A step yielded twice in one run runs once.

The body yields what it needs, then does the work. Returning a workspace
carries its revision to dependent steps. The step's type carries what the body
returns, how it can fail, and the services it needs.

[Example](../../examples/exported-actions/.agents/ci/actions.ts#symbol=check "source")

A direct `effect-ci run check` still resolves checkout because the step owns
that dependency. Ordering only in a default workflow cannot provide this guarantee.

Policy is piped on. Each operator returns a step, and they apply in order:

```ts
export const test = CI.step("test", function* () { … }).pipe(
  CI.timeout("10 minutes"), // each attempt
  CI.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
  CI.memory("8 GiB"),
)
```

`CI.retry` takes the options of `Effect.retry`. It repeats the body, not the
steps the body yields: each of those runs once. On a host, each command is its
own durable checkpoint.

## Errors

A step's type says how it can fail. Catch a failure by its tag; the step shows ⚠
and the run passes:

```ts
yield* lint.pipe(Effect.catchTag("CommandError", (error) => Effect.log(error.exitCode)))
```

| Tag | From |
| --- | --- |
| `CI.CommandError` | `workspace.exec`: the command's `exitCode` and `output` |
| `CI.WorkspaceError` | Reading, checkpointing or restoring files |
| `CI.SourceError` | `source.checkout` |
| `CI.SecretError` | `CI.env` and `CI.secret` |
| `CI.ApprovalRejected`, `CI.ApprovalUnavailable` | `CI.approval` |
| `CI.StepCanceled` | `CI.concurrency` |
| `CI.StepsFailed` | `CI.all`: every failure, in `errors` |
| `TimeoutError` | `CI.timeout`, from Effect |

A Promise becomes an Effect with an error of its own, so the step's type has it too:

```ts
class FetchError extends Schema.TaggedError<FetchError>()("FetchError", { cause: Schema.Defect() }) {}

export const notes = CI.step("notes", function* () {
  return yield* Effect.tryPromise({
    try: (signal) => fetch("https://example.com/notes.md", { signal }).then((response) => response.text()),
    catch: (cause) => new FetchError({ cause }),
  }).pipe(CI.whenPlanning(() => ""))
})
```

A step depends on what its body yields, in the order it yields them. Yield
every step it depends on, including gates such as tests before a publication,
and use `CI.all` for prerequisites that can run together. See
[Run actions in parallel](./WORKFLOW.md#run-actions-in-parallel).

A step that takes arguments is a function that returns a step:

```ts
export const install = (options: InstallOptions = {}) =>
  CI.step("install", function* () { … })
```

[Exports](../../examples/exported-actions) · [Retries](../../examples/retry) ·
[Rollback](../../examples/rollback-compensation) · [Timeouts](../../examples/execution-policy)

## always

`.pipe(CI.always)` runs a step every time. Any other step can be reused while its
traced inputs are unchanged. See [CI.always](./ALWAYS.md).

## rollback

`.pipe(CI.rollback(undo))` gives a step a step that reverses it. The undo step
runs once if the step fails after its retries, or a later step fails. Earlier
rollbacks unwind in reverse completion order, and the run still reports the
original failure:

[Roll back a deploy](../../examples/rollback-compensation/.agents/ci/actions.ts#symbol=deploy "source")

## One step at a time across runs

`.pipe(CI.concurrency(group))` puts a step in a group. Yield the steps it needs
in the workflow, before it: a step can't yield another while it holds a group.
Across runs that share a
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

Inside a step, `yield* CI.Attempt` is the one-based attempt number under a
retry policy, `yield* CI.executionMode` is `"plan"` or `"execute"`, and
`yield* CI.forced` says the run skips cache reuse. When a rollback
fails after the original failure, the step fails with `RollbackError`, which
keeps both causes.

A plan records `workspace.exec` without running it. For anything else a plan can't
do, `effect.pipe(CI.whenPlanning(() => value))` gives the plan `value` instead:

[Publish through a service](../../examples/containerless-site/.agents/ci.ts "source 'CI.whenPlanning'")

[Execution mode and force](./src/index.ts#symbol=executionMode "source")
