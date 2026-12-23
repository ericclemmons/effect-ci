# Preinstall tools for every CI run

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Bake tools into the runner image instead of installing them on every run.

This changes the image every run starts in. To give one workflow its own image
on an Effect CI host, see [Customize a container](../customize-container).

The snippets on this page come from this example's files, which CI runs end to
end.

## Write the Dockerfile

Start from Debian, add the tools your actions need (here Python), and copy in
the Sandbox shim. The container stays alive until the runner stops it:

[`Dockerfile`](./Dockerfile "source {4}")

## Use the tool in an action

Create `.agents/ci/actions.ts`. The portable action only runs the tool; it
does not install it:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source")

Create `.agents/ci.ts`:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Select the image in the runner

In `src/worker.ts`, the Workflow entrypoint runs actions in the `workspace`
image:

[`src/worker.ts`](./src/worker.ts#symbol=EffectCIWorkflow "source {3}")

## Use it on Cloudflare

The [example runner configuration](../../test/apps/example-runner/cloudflare.config.ts)
builds this Dockerfile as its `workspace` image:

[Example runner configuration](../../test/apps/example-runner/cloudflare.config.ts#symbol=workspace "source {5}")

With Docker and an authorized Cloudflare account:

```sh
pnpm --filter @effect-ci/example-runner exec cf deploy
cf workflows instances create effect-ci-example-custom-runner-image --body '{"instance_id":"custom-image-1","params":{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"FULL_COMMIT_SHA"}}'
```

Choose your own resource names before deploying into another account.
To add a system package to one workflow's image, see [Install system tools](../system-package).
