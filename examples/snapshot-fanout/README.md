# Run checks in parallel, each with its own files

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Checks run at the same time and can't overwrite each other's files. On your
machine the shared preparation runs once. On an Effect CI host each check's
Container runs it itself.

The snippets on this page come from this example's files, which CI runs end to
end.

## Prepare the workspace

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source and select the `app` directory:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Prepare the workspace. Here preparation writes one file in place of a real
install:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=prepare "source")

## Branch from the prepared workspace

Each check yields the same `prepare()` dependency, then writes `branch.txt`
without changing the other's files or the prepared workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=isolatedCheck "source {4}")

Create one check per branch:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L28-L29 "source")

## Run the branches in parallel

Create `.agents/ci.ts`. Neither check yields the other, so both run
at once. On your machine `prepare()` runs once. Exporting `left` and `right` lets an Effect CI
host run each check in its own Container; each Container checks out and runs
`prepare()` itself, as a GitHub job does:

[`.agents/ci.ts`](./.agents/ci.ts "source {5-6,8}")

The workflow also exports a [local adapter](./.agents/ci/local.ts) for
`effect-ci run`. It copies the example's `app/` directory per action. It
isolates files, not untrusted commands from the host. Cloudflare uses workspace
snapshots and separate containers.

## Run it

```sh
cd examples/snapshot-fanout
effect-ci run
```

## Compare with GitHub Actions

GitHub Actions uploads the prepared file as an artifact, then downloads it into
each matrix job:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L11-L51 "source")
