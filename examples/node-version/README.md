# Run CI with your project’s Node.js version

> [!NOTE]
> Runs inside this repository only: `@effect-ci/local-container` is not on npm.

Run CI with the version your project declares.

The snippets on this page come from this example's files, which CI runs end to
end.

## Declare the version

Add a `.node-version` file with an exact version:

[`.node-version`](./.node-version "source")

The capability also reads `.nvmrc` and an exact `package.json#devEngines.runtime`
declaration. `engines.node` describes compatibility, not the selected runtime.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source and yield `CI.Toolchain.node(workspace)` to install
Node.js. `node.exec` runs the tests with the installed version:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=test "source 'node.exec('")

The test fails if the running version differs from the file:

[`test/version.test.js`](./test/version.test.js "source")

Only need the version string? `yield* CI.Toolchain.resolveNode(workspace)`
reads it without installing anything.

## Define the workflow

Create `.agents/ci.ts`. The toolchain installs Node.js through Mise,
so the `local` runner uses a container image that includes Mise:

It tests pull requests, pushes (a local run is a push of your branch) and
merge-queue checks:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

With Docker running:

```sh
cd examples/node-version
effect-ci run
```

See [Multiple runtimes with Mise](../mise-toolchain) to select more than one
runtime.

## Compare with GitHub Actions

GitHub Actions reads the same file through `actions/setup-node`:

[`.github/workflows/github.yml`](./.github/workflows/github.yml "source")
