# Run CI locally without installing its tools

> [!NOTE]
> Runs inside this repository only: `@effect-ci/local-container` is not on npm.

Keep CI's tools and system packages out of your machine.

The workflow selects `node:24-bookworm`. Effect CI starts one Docker container,
mounts the example at `/workspace`, and runs its actions there. Source edits
remain visible on the host.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts` with your usual actions. Nothing in them
refers to the container. This example adds one action that proves the commands
run on Linux:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyContainer "source")

It also defines `test`. Both run on `CI.workspace`: this run's checkout with
dependencies installed, once per run. See the
[full actions file](./.agents/ci/actions.ts).

## Select the container in the workflow

Create `.agents/ci.ts`. Export a `local` runner that names the
image. `effect-ci run` uses it for local runs:

[`.agents/ci.ts`](./.agents/ci.ts "source {2,14-15}")

## Run it

With Docker running:

```sh
cd examples/local-container
effect-ci run
```

On your machine, planning doesn't start a container:

```sh
effect-ci plan
```

## Compare with GitHub Actions

A GitHub job container does the same with `container:`:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L11-L19 "source {4}")
