# Test and build a pnpm project

Install once, lint, test, then build. GitHub's `pnpm/setup` selects Node.js 24.
Effect CI uses the runner's Node.js and pnpm. Use Node.js 24 and the pnpm
version below locally, or [pin Node.js in the project](../node-version/).

## Pin pnpm in package.json

This example sets the `packageManager` field and commits `pnpm-lock.yaml`. The
checks call your existing scripts:

[`package.json`](./package.json "source {6}")

## Run on pull requests and pushes to main

`effect-ci run` is a `Push` of your branch, so it runs everything. The GitHub
workflows only subscribe to pull requests and pushes to `main`. `MergeQueue`
checks a commit before the Effect CI host lands it on `main`.

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run scripts in order

Each `CI.step` reports a separate command. The default workflow and the
named CLI targets below share the same commands. `--ignore-workspace`
keeps pnpm on this example's own lockfile inside the effect-ci monorepo; drop it
in a standalone project:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source")

## Run it

```sh
cd examples/node-pnpm
effect-ci run
```

The named exports also let you stop early: `effect-ci run test` runs through
test and skips build. See [optional checks](../optional-checks/) for a
nonblocking format check.

## Compare with GitHub Actions

[`.github/workflows/github.yml`](./.github/workflows/github.yml "source")
