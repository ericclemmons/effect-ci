# Deploy the backend before the frontend

Deploy the backend before the frontend that needs it.

```text
install → build applications → deploy backend → deploy frontend
```

The recipe installs its own npm workspace (`apps/*`) from its lockfile, so it
runs from this directory alone. Each Worker in `apps/` has an ordinary `cf`
configuration, such as [`apps/backend/cloudflare.config.ts`](./apps/backend/cloudflare.config.ts).

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source and install the workspace once:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source")

Build both applications in one action. Each deployment depends on this shared
build, so it runs once:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source")

Deploy the backend from the build output. The frontend deployment calls
`deployBackend()`, so it cannot start until the backend is deployed:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deployBackend "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deployFrontend "source 'yield* deployBackend'")

Export one aggregate deploy action that calls the two deployments in order:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deploy "source")

## Condition the whole group

Create `.agents/ci.ts`. Pull requests and manual runs deploy. On a push,
`CI.when` gates the aggregate deploy action, so both deployments and their
shared build run only for pushes to `main`. The condition appears in the plan.

[`.agents/ci.ts`](./.agents/ci.ts "source {6-8}")

## Run it

```sh
cd examples/ordered-deploy
EFFECT_CI_EVENT=workflow_dispatch effect-ci run
```

A plain `effect-ci run` is a push of your branch: off `main`, it skips the deploy.

The two Workers build with `cf build` and deploy with
`cf deploy --prebuilt --dry-run`. No credentials or live deployment are needed.

## Compare with GitHub Actions

GitHub Actions lists the same commands as steps in one job:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L12-L25 "source")
