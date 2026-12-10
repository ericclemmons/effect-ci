# CI.image

Use `yield* CI.image(dockerfile)` at the top of a workflow to run it in a
container built from that Dockerfile, like GitHub's `runs-on` or a job
`container:`. The path is relative to the project.

A path that names no file fails the workflow with `CI.ImageNotFoundError` when it
plans, locally too.

[Signature](./src/index.ts#symbol=image "source")

The host deploy finds every `CI.image` call in `.cloudflare/ci/*.ts`, builds the
image and names it after a hash of the Dockerfile's content. A hosted run that
starts in another image stops at once, and the host runs it again in the right
image. A local run uses your machine, so the call is a no-op.

[Build and publish a container image](../../examples/custom-container-image) ·
[Use a custom runner image](../../examples/custom-runner-image)
