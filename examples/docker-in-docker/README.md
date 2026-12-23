# Build and run your app’s Docker image in CI

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Run a project's Dockerfile inside a Cloudflare CI container.

This builds an inner project image; [custom runner images](../custom-runner-image)
configure the outer environment.

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with your Dockerfile

Use your project's existing Dockerfile. This example's image prints one file:

[`app/Dockerfile`](./app/Dockerfile "source")

## Define the actions

Create `.agents/ci/actions.ts`. These actions are portable: they run the
same way locally and on Cloudflare. Start with the SDK import and a checkout
action:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Build the project's image from the `app` directory:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=buildImage "source 'docker build --network=host --tag effect-ci-user-image app'")

Run the built image:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=runImage "source 'docker run --network=host --rm effect-ci-user-image'")

## Define the workflow

Create `.agents/ci.ts`. Running the image builds it first:

[`.agents/ci.ts`](./.agents/ci.ts "source {6,8}")

## Run it locally

```sh
cd examples/docker-in-docker
effect-ci run
```

Locally, the same actions use the host's Docker daemon; no nested daemon starts.

## Run it on an Effect CI host

`CI.image(new URL("./Dockerfile", import.meta.url))` runs the workflow in a
container built from [`.agents/ci/Dockerfile`](./.agents/ci/Dockerfile),
which adds Docker Engine, like `runs-on` or a job `container:`. The host builds
the image and starts the Docker daemon for every run in it. Locally it only
checks the Dockerfile exists: the workflow uses your machine's Docker.

## Run it on Cloudflare

On Cloudflare, the actions run inside a CI container that starts its own Docker
daemon.

Create the outer image. It supplies Docker and the Sandbox shim:

[`Dockerfile`](./Dockerfile "source {1,6-8}")

Add the container, its Durable Object, and the Workflow to `cloudflare.config.ts`:

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

Create the Worker. Its Workflow entrypoint starts the nested Docker daemon and
waits until `docker info` succeeds before running actions:

[`src/worker.ts`](./src/worker.ts "source {13-24}")

After deploying the Worker:

```sh
cf workflows instances create effect-ci-docker-in-docker --body '{"params":{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"FULL_COMMIT_SHA"}}'
```

Use the Workflow name in your deployed configuration. The local Container
emulator lacks the kernel privileges this nested daemon needs.
