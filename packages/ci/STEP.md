# CI.step

Use `CI.step(id, body, options?)` for a named operation that owns its
prerequisites. The step is an Effect: yield it from another step or a workflow,
or export it as a CLI target. A step yielded twice in one run runs once.

The body yields what it needs, then does the work. Returning a workspace
carries its revision to dependent steps. Use `CI.step<Result>` when the result
is intentionally another type.

[Example](../../examples/exported-actions/.agents/ci/actions.ts#symbol=check "source")

A direct `effect-ci run check` still resolves checkout because the step owns
that dependency. Ordering only in a default workflow cannot provide this guarantee.

Retries and timeouts belong in the third argument. The runtime retries and
times the whole body. On a host, each command is its own durable checkpoint.
Inside the body, `Effect.timeout` and `Effect.retry` work as usual; around a step they stop with the option to use.

[Retry and timeout options](./src/index.ts#symbol=WorkflowStepConfig "source")

A step depends on what its body yields, in the order it yields them. Yield
every step it depends on, including gates such as tests before a publication,
and use `CI.all` for prerequisites that can run together. See
[Run actions in parallel](./WORKFLOW.md#run-actions-in-parallel).

A step that takes arguments is a function that returns a step:

```ts
export const install = (options: InstallOptions = {}) =>
  CI.step("install", function* () { … })
```

Provide a service around a step, or around several, as anywhere in Effect. The step gets
the same value on a host, also when the event decides it:

```ts
Push: ({ branch }) =>
  deploy.pipe(Effect.provideService(Stage, branch === "main" ? "production" : "preview"))
```

A step that several others use runs once. When it uses a service, provide the same value in
all of them, or inside the step: a plan stops when they differ. For both values, make two steps.
Two different clients (objects with functions) can't be told apart: the first one counts.

[Exports](../../examples/exported-actions) · [Retries](../../examples/retry) ·
[Rollback](../../examples/rollback-compensation) · [Timeouts](../../examples/execution-policy)

## always

`.pipe(CI.always)` runs a step every time. Any other step can be reused while its
traced inputs are unchanged. See [CI.always](./ALWAYS.md), also for
[content from outside your repository](./ALWAYS.md#content-from-outside-your-repository).

## rollback

`.pipe(CI.rollback(undo))` gives a step a step that reverses it. The undo step
runs once if the step fails after its retries, a later step fails or an approval
is refused. Earlier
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

Inside a step, `yield* CI.Attempt` is the one-based attempt number under a
retry policy, `yield* CI.executionMode` is `"plan"` or `"execute"`, and
`yield* CI.forced` says the run skips cache reuse. When a rollback
fails after the original failure, the step fails with `RollbackError`, which
keeps both causes.

A plan records `workspace.exec` without running it. For anything else a plan can't
do, `effect.pipe(CI.whenPlanning(() => value))` gives the plan `value` instead:

[Publish through a service](../../examples/containerless-site/.agents/ci.ts "source 'CI.whenPlanning'")

A plan doesn't make a step's own `fetch` either. The step gets an empty answer (`200`, `{}`) and
goes on, so the plan still shows the secrets and approvals after it:

- If the workflow uses what such a step returns, only a run knows what comes next. A host then runs the workflow whole, in one Container.
- A secret that only the answer asks for isn't in the plan, so a host doesn't give it: ask for it before the call.
- Other calls of a step's own code are made while planning: `node:http`, a file it writes, a process it starts. Put them in a command, or in `CI.whenPlanning`.

[Execution mode and force](./src/index.ts#symbol=executionMode "source")
