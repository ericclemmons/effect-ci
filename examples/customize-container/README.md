# Customize a container

Give a workflow its own container image: a Dockerfile beside the workflow, here
adding Bun to the host's Node.js image.

To bake tools into every run's image instead, see
[Customize the CI container](../custom-runner-image).

## Write the Dockerfile

[`.cloudflare/ci/Dockerfile`](./.cloudflare/ci/Dockerfile "source {8}")

## Name it from the workflow

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts "source {6}")

The path resolves from the workflow file, like an import. A typo fails the plan:

```console
$ effect-ci plan
Error [CI_WORKFLOW_FAILED]: CI.Image: no Dockerfile at …/.cloudflare/ci/Dockerfil. Name it relative to the workflow file: CI.Image(new URL("./Dockerfile", import.meta.url))
```

## Use what the image adds

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=bunVersion "source 'bun --version'")

[`.cloudflare/ci/actions.ts`](./.cloudflare/ci/actions.ts#symbol=runWithBun "source 'bun hello.ts'")

[`hello.ts`](./hello.ts "source")

## Run it

```console
$ cd examples/customize-container
$ effect-ci run
1.4.5
Hello from Bun 1.4.5

CI execution summary: customize-container
Environment: development

✓ checkout

✓ bun version depends on checkout

✓ run with bun depends on bun version
```

Locally, `CI.Image` only checks the Dockerfile exists; the actions use your
machine's Bun.

## Change the image in a pull request

```diff
-COPY --from=oven/bun:1.3.5@sha256:… /usr/local/bin/bun /usr/local/bin/bun
+COPY --from=oven/bun:1.3.6@sha256:… /usr/local/bin/bun /usr/local/bin/bun
+RUN apt-get update && apt-get install --yes python3-venv
```

The image is named after the Dockerfile's content (`image-<sha256[:12]>`). The
pull request's own run uses the new image:

| The host has `image-<hash>` | The run |
| --- | --- |
| Yes (unchanged Dockerfile, or a run built it in the last 14 days) | Runs in it at once |
| No | Adds `build image-<hash>` and `push image-<hash>` steps, builds from its own checkout, then runs in the new image |
| No, and the host has no deploy credentials | Fails: `This run needs image image-<hash> built from .cloudflare/ci/Dockerfile, which the host doesn't have.` plus what to do |

A failed build prints `Retry: effect-ci push`.

Host setup: [SELF-HOST.md](../../apps/effect-ci/SELF-HOST.md#an-image-for-one-workflow).

## Compare with GitHub Actions

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L13-L21 "source")
