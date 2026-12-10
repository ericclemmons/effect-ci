# Rerun only affected checks

Rerun the failed action and its consumers—not every successful check.

Effect CI learns dependencies from actions yielding other actions. You do not
declare a separate dependency graph. In this example:

- Rerun `test`: execute test and build; reuse lint and format.
- Rerun `install`: execute all checks and build; reuse checkout.
- Rerun optional `format`: execute format only.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.cloudflare/ci/actions.ts`. Start with the SDK import:

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#L1 "source")

Check out the source first:

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=checkout "source")

`install` depends on `checkout` because it yields it:

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=install "source 'yield* checkout()'")

Each check yields `install`, so a rerun of `install` also reruns every check:

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=lint "source 'yield* install()'")

`format` and `test` follow the same shape. `build` yields `test`, so build
depends on test:

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=build "source 'yield* test()'")

## Define the workflow

Create `.cloudflare/ci/workflow.ts`. Lint, the optional format check and build
(with its test) start together once install is ready. Build depends on test, so
rerunning `test` also reruns `build`:

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts "source {6-9}")

## Plan a rerun

The runtime's `planRerun` (from `@effect-ci/ci/internal`, which hosts use)
takes a workflow plan and the actions to rerun. It returns the actions to
execute again and the actions to reuse. The example's test checks each case
above:

[`.cloudflare/ci/tests/dependency-aware-reruns.test.ts`](./.cloudflare/ci/tests/dependency-aware-reruns.test.ts#L7-L16 "source")

An unknown action name fails with `WorkflowPlanError`:

[`.cloudflare/ci/tests/dependency-aware-reruns.test.ts`](./.cloudflare/ci/tests/dependency-aware-reruns.test.ts#L30-L34 "source")

[Immutable attempts](../immutable-attempts) shows how to create the next run
without changing the previous one.

## Run it

```sh
cd examples/dependency-aware-reruns
effect-ci run
```
