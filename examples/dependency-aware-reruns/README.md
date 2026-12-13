# Rerun a failed check and the jobs that depend on it

Rerun the failed action and its consumers—not every successful check.

Effect CI learns dependencies from actions yielding other actions. You do not
declare a separate dependency graph. In this example:

- Rerun `test`: execute test and build; reuse lint and format.
- Rerun `install`: execute all checks and build; reuse checkout.
- Rerun optional `format`: execute format only.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source first:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

`install` depends on `checkout` because it yields it:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source 'yield* checkout()'")

Each check yields `install`, so a rerun of `install` also reruns every check:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=lint "source 'yield* install()'")

`format` and `test` follow the same shape. `build` yields `test`, so build
depends on test:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source 'yield* test()'")

## Define the workflow

Create `.agents/ci.ts`. Lint, the optional format check and build
(with its test) start together once install is ready. Build depends on test, so
rerunning `test` also reruns `build`:

[`.agents/ci.ts`](./.agents/ci.ts "source {6-9}")

## Plan a rerun

The runtime's `planRerun` (from `@effect-ci/ci/internal`, which hosts use)
takes a workflow plan and the actions to rerun. It returns the actions to
execute again and the actions to reuse. The example's test checks each case
above:

[`.agents/ci/tests/dependency-aware-reruns.test.ts`](./.agents/ci/tests/dependency-aware-reruns.test.ts#L7-L16 "source")

An unknown action name fails with `WorkflowPlanError`:

[`.agents/ci/tests/dependency-aware-reruns.test.ts`](./.agents/ci/tests/dependency-aware-reruns.test.ts#L30-L34 "source")

[Immutable attempts](../immutable-attempts) shows how to create the next run
without changing the previous one.

## Run it

```sh
cd examples/dependency-aware-reruns
effect-ci run
```
