# Run Node.js and Python versions set in Mise

> [!NOTE]
> Runs inside this repository only: `@effect-ci/local-container` is not on npm.

Use the Node and Python versions already declared in `mise.toml`.

Later commands use `mise.exec(...)`, so no shell activation is needed.
Tool downloads live under `.effect-ci/cache/mise`.

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with your mise.toml

Use your project's existing `mise.toml`:

[`mise.toml`](./mise.toml "source")

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import and checkout:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Install every tool in `mise.toml`:

[Install toolchain](./.agents/ci/actions.ts#symbol=installToolchain "source {3,5}")

Run commands through `mise.exec(...)` so they use the installed versions. This
example checks the exact Node and Python versions:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyNode "source 'mise.exec'")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyPython "source 'mise.exec'")

## Define the workflow

Create `.agents/ci.ts`. Local runs use the official mise image in a
[local container](../local-container):

[`.agents/ci.ts`](./.agents/ci.ts "source {14-17}")

## Run it

With Docker running:

```sh
cd examples/mise-toolchain
effect-ci run
```

## Compare with GitHub Actions

The same checks with `jdx/mise-action`:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L11-L18 "source")
