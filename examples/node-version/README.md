# Choose a Node.js version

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

Check out the source and install Node.js in one action. `CI.Toolchain.node`
reads the version. `yield* node.install` runs Mise and returns the workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=installNode "source 'CI.Toolchain.node(workspace)'")

Run commands with that version through `node.exec`. This example checks that the
running Node.js matches the declared version:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyNode "source 'node.exec('")

## Define the workflow

Create `.agents/ci.ts`. The toolchain installs Node.js through Mise,
so the `local` runner uses a container image that includes Mise:

GitHub starts the workflow on pull requests and pushes to `main`.
The local CLI uses `workflow_dispatch`.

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
