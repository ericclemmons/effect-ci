# Give one workflow its own Dockerfile

Give a workflow its own container image: a Dockerfile beside the workflow, here
adding Bun to the host's Node.js image.

To bake tools into every run's image instead, see
[Use a custom runner image](../custom-runner-image).

## Write the Dockerfile

[`.agents/ci/Dockerfile`](./.agents/ci/Dockerfile "source {8}")

## Name it from the workflow

[`.agents/ci.ts`](./.agents/ci.ts "source {6,13}")

The path resolves from the workflow file, like an import. A typo fails the plan:

```console
$ effect-ci plan
Error [CI_WORKFLOW_FAILED]: CI.image: no Dockerfile at …/.agents/ci/Dockerfil. Name it relative to the workflow file: CI.image(new URL("./Dockerfile", import.meta.url))
```

## Use what the image adds

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=bunVersion "source 'bun --version'")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=runWithBun "source 'bun hello.ts'")

[`hello.ts`](./hello.ts "source")

## Run it

```console
$ cd examples/customize-container
$ EFFECT_CI_EVENT=workflow_dispatch effect-ci run
▸ bun version  $ bun --version
  bun version │ 1.5.0
✓ bun version  0.4s
▸ run with bun  $ bun hello.ts
  run with bun │ Hello from Bun 1.5.0
✓ run with bun  0.2s

✓ passed in 2.2 s                                                          ran 2

  bun version   0.4 s                                █████████  ← longest
  run with bun  0.2 s                                            ████

ci profile · every call
```

Locally, `CI.image` only checks the Dockerfile exists; the actions use your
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
| No, and the host has no token issuer (deployed before setup created one) | Fails: `This run needs image image-<hash> built from .agents/ci/Dockerfile, which the host doesn't have.` plus what to do |

A failed build prints `Retry: effect-ci push`.

Host setup: [SELF-HOST.md](../../apps/effect-ci/SELF-HOST.md#an-image-for-one-workflow).

## Compare with GitHub Actions

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L13-L21 "source")
