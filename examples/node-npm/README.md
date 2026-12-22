# Test and build an npm project

Both workflows use the Node.js and npm on the runner. Neither enforces LTS.
To pin Node.js, [read the version from your project](../node-version/).

## Start with your npm scripts

Use your project's existing `package.json` and `package-lock.json`. The workflow
runs these scripts by name:

[`package.json`](./package.json#json=scripts "source")

## Run the scripts

GitHub starts both workflows on pull requests and pushes to `main`.
`effect-ci run` is a `Push` of your branch, so it runs the scripts too.
`MergeQueue` checks a commit before the Effect CI host lands it on `main`.

[`.agents/ci.ts`](./.agents/ci.ts "source")

Each step yields `CI.workspace`, so it says what it needs: your checkout, with `npm ci`
run once. `CI.all` runs the three at once. A second run with nothing changed reuses
them; only the install runs again.

`effect-ci run test` runs the install and test alone. To run scripts by name without
writing a workflow, use [script discovery](../zero-config/).

## Run it

```sh
cd examples/node-npm
effect-ci run
```

## Compare with GitHub Actions

The same pipeline as plain GitHub Actions YAML:

[`.github/workflows/github.yml`](./.github/workflows/github.yml "source")

## Hosted runner

`effect-ci run --workflow examples/node-npm/.agents/ci.ts` runs this
workflow where you invoke it, with the same commands your host runs.
`effect-ci push` runs the pushed commit on your host, not local edits. No
recipe-specific deployment is required.

## Task-cache limitation

Use [pnpm](../node-pnpm/) when you need Vite+ task-cache reuse with the hosted
runner. npm workflows can run, but the default task cache does not survive their
frozen installs.

[npm ci removes existing node_modules contents](https://docs.npmjs.com/cli/v11/commands/npm-ci/),
including the [Vite+ task cache](https://viteplus.dev/guide/cache) at
`node_modules/.vite/task-cache`. The host restores that path before installation,
so a restored snapshot alone does not establish a task-cache hit.

The standalone host installs dependencies before invoking the project CLI; an
inferred workflow installs again. Either clean install clears the task
cache. The separate npm download cache at `.effect-ci/cache/npm` does not hold
task results, and the host's default transport policy preserves only the Vite+
task-cache path.

Keep `npm ci`. `npm install` can update the lockfile; it is not a task-cache fix. The runner does not save
and restore Vite+ state around npm installs. A pnpm recommendation also does not
guarantee a hit: matching task inputs and readable cache-hit output from a second
run are still required.
