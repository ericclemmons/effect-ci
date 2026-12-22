# Start CI from a deployment webhook

Send a deployment event through the same build/deploy workflow as other CI.

The snippets on this page come from this example's files, which CI runs end to
end. The example builds a small Worker configured in
[`cloudflare.config.ts`](./cloudflare.config.ts); use your project's existing
Worker instead.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source and install dependencies:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source")

Build the Worker:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source")

Deploy the prebuilt output. The example passes `--dry-run`, so it does not
publish:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deploy "source '--dry-run'")

Calling a deploy hook means "deploy now", so `CI.always` runs the deploy every
time, even when the code hasn't changed and the build is reused.

## Define the workflow

Create `.agents/ci.ts`. The `requested` condition matches both
`deploy_hook` and GitHub's `deployment` event. The workflow deploys only when it
matches, so pull requests skip deployment:

[`.agents/ci.ts`](./.agents/ci.ts "source {5,7}")

Receiving and authenticating an HTTP webhook belongs to the hosted service.

## Run it

From the repository root:

```sh
cd examples/deploy-hook
EFFECT_CI_EVENT=deploy_hook effect-ci run
```

## Run on GitHub

To run the same workflow from GitHub's `deployment` event, call the shared
Effect CI workflow. Manual runs simulate a `deploy_hook` so they exercise
the same dry run:

[`.github/workflows/effect-on-github.yml`](./.github/workflows/effect-on-github.yml "source")

## Compare with GitHub Actions

The same steps as a plain GitHub Actions workflow:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L12-L21 "source")
