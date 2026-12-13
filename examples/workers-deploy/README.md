# Test and deploy a Cloudflare Worker

Test, build, and deploy one Worker. This is the usual continuous-deployment
pipeline. Other deployment recipes add ordering, triggers, or approvals to it.

```text
install → test ┐
        → build ┴→ deploy
```

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with your Worker

Use your existing Worker. This one serves a page and a health route:

[`src/index.ts`](./src/index.ts "source")

Its settings name the Worker and its entrypoint:

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

## Add package scripts

CI calls the same package scripts that a conventional GitHub Actions job runs.
The [tests](./test/worker.test.ts) import the Worker's `fetch` handler directly.

[`package.json`](./package.json#json=scripts "source {5}")

## Define the actions

Create `.agents/ci/actions.ts`. Check out the source and install
dependencies:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source")

Test and build each start from the installed workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=test "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source")

`deploy` runs only after both the tests and the build pass. It deploys the
built workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deploy "source {2-3}")

## Define the workflow

Create `.agents/ci.ts`. Pull requests, pushes to `main`, and manual runs all
select `deploy`:

[`.agents/ci.ts`](./.agents/ci.ts "source {7-10}")

## Run it

```sh
cd examples/workers-deploy
effect-ci run
```

## What the evidence proves

The `deploy` script runs `cf deploy --prebuilt --dry-run`, so CI needs no account
or API token. A passing run shows that the tests pass, `cf build` produces a
Worker bundle, and `cf deploy` accepts that prebuilt bundle and its settings.
It does not show that the Worker was uploaded or that it serves traffic.

To deploy for real, remove `--dry-run` and give the deploy step Cloudflare
credentials. Use [short-lived Wrangler credentials](../oidc-wrangler) or a
`CLOUDFLARE_API_TOKEN` secret. To deploy only from `main`, wrap `deploy` in the
condition from [Deploy only on matching branches or events](../conditional-deploy).

## Compare with GitHub Actions

The same pipeline as one GitHub Actions job:

[GitHub Actions comparison](./.github/workflows/github.yml#L12-L24 "source")
