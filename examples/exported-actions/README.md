# Run one check from the terminal

Expose useful goals without exposing every setup step.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import and a checkout
action:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Add the check you want to run by name. It yields `checkout`, so checkout runs
first:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=check "source {2}")

## Export the goal from the workflow

Create `.agents/ci.ts`. Only named `CI.action` exports from the
workflow file become CLI targets. This one exports `check` and not `checkout`:

[`.agents/ci.ts`](./.agents/ci.ts "source {5-7}")

## Run it

From the repository root:

```sh
cd examples/exported-actions
effect-ci list
effect-ci run check
```

`check` runs its checkout prerequisite automatically. Checkout remains private.

From the repository root, run the same exported goal with
`effect-ci run check --workflow examples/exported-actions/.agents/ci.ts`.
`effect-ci push` runs the pushed commit on your host; no recipe-specific deployment is required.
