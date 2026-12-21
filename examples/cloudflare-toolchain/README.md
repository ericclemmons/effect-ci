# Run Python builds on Cloudflare

Add Python and pinned Python build tools to the image your workflow runs in, with
one Dockerfile that the Effect CI host, a Cloudflare Worker runner and
`effect-ci run` all build.

The snippets on this page come from this example's files, which CI runs end to
end.

## Write the Dockerfile

Create `.agents/Dockerfile`. Start from the host's Node.js image, install Python
and pip with `apt-get`, then the pinned build tools:

[`.agents/Dockerfile`](./.agents/Dockerfile "source {7,9}")

## Use the tools in an action

Create `.agents/ci/actions.ts`. Check out the source, then build. No action
installs anything:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source")

## Name the image from the workflow

Create `.agents/ci.ts`. It builds on pushes, pull requests, merge-queue checks
and manual runs. `CI.image` runs it in the
Dockerfile's image on an Effect CI host, and the `local` export builds the same
Dockerfile for `effect-ci run`'s local container:

[`.agents/ci.ts`](./.agents/ci.ts "source 'Dockerfile'")

A Cloudflare Worker has no `import.meta.url`, so the Worker runner skips
`CI.image` and names the same Dockerfile in `cloudflare.config.ts`:

[`cloudflare.config.ts`](./cloudflare.config.ts "source {6}")

## Run it

With Docker running:

```console
$ cd examples/cloudflare-toolchain
$ EFFECT_CI_EVENT=workflow_dispatch effect-ci run
Successfully built effect_ci_toolchain-0.0.0.tar.gz and effect_ci_toolchain-0.0.0-py3-none-any.whl

CI execution summary: effect-ci-cloudflare-toolchain-fixture
Environment: local-container

✓ checkout
✓ build python package depends on checkout
```

## Run it on Cloudflare

The runner adapter in `src/worker.ts` runs the workflow in a Cloudflare Workflow:

[`src/worker.ts`](./src/worker.ts#symbol=EffectCIWorkflow "source")

After deploying the [example host](../../test/apps/example-runner), which builds
the same Dockerfile as its `python` image:

```sh
cf workflows instances create effect-ci-example-python-toolchain --body '{"instance_id":"python-build-1","params":{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"FULL_COMMIT_SHA"}}'
```

The result is a wheel and source archive.

## Compare with GitHub Actions

A GitHub-hosted runner cannot build its own image for a job, so each run
installs Python's packages with `sudo` and a virtual environment:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L13-L28 "source")
