# Reuse Vite+ build output across runs

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Reuse build output without maintaining input and output globs.

Vite+ observes the task's file reads and writes. A matching run restores output
and skips the command. Effect CI only preserves the task cache between runs.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define a Vite+ task

Add `vite-plus` to your app's dependencies:

[`app/package.json`](./app/package.json#json=dependencies "source")

Define the build as an ordinary Vite+ task in `vite.config.ts`. It is cached by
default, with no input or output lists:

[`app/vite.config.ts`](./app/vite.config.ts "source {6}")

Network, time, and environment dependencies need explicit tracking when
filesystem observation cannot capture them.

## Define the actions

Create `.agents/ci/actions.ts`. Import the SDK:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source and install the app's dependencies:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source")

Run the task with `vp run`. `npx` finds the app's own `vp`:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source {3}")

## Define the workflow

Create `.agents/ci.ts`. It runs the build:

[`.agents/ci.ts`](./.agents/ci.ts "source")

The [runner](./src/worker.ts) automatically preserves `node_modules/.vite/task-cache`,
including the nested app's cache. No cache key or paths are needed in the workflow.

## Run it twice

```sh
cd examples/vite-plus-cache
effect-ci run
effect-ci run
```

The second run reports a cache hit. Change a file the build reads and it rebuilds.
`vp run` prints its own cache summary, including every reason for a miss.

## Skip the cache

Vite+ caches by file inputs, so it can skip a deploy even after remote state
changed, for example after a production rollback. Run the task with
`vp run --no-cache` when it must run.

## Cache an existing workflow

Locally, `workspace.exec` runs a package.json script such as
`workspace.exec("npm run build")` with `vp run --cache` wherever `vp` is
installed, so package scripts are cached too. See [zero-config](../zero-config).
Any other command, such as `cf deploy`, is traced: it replays while the files it
read, such as the build output, are unchanged. A command that writes
`node_modules` (an install) always runs. `effect-ci run --force` runs every command.

[Automatic data tracking](https://viteplus.dev/guide/automatic-data-tracking)
owns input/output discovery. Cache-enabled tasks track file reads and writes;
arbitrary commands may still need explicit environment-variable configuration.

## Compare with GitHub Actions

The GitHub Actions workflow saves and restores the task cache with
`actions/cache`:

[GitHub Actions comparison](./.github/workflows/github.yml#L11-L31 "source")
