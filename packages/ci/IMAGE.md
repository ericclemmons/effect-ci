# CI.Image

Use `yield* CI.Image(dockerfile)` at the top of a workflow to run it in a
container built from that Dockerfile, like GitHub's `runs-on` or a job
`container:`. The path is relative to the project.

[Signature](./src/index.ts#symbol=Image "source")

The host deploy finds every `CI.Image` call in `.cloudflare/ci/*.ts`, builds the
image and names it with `CI.imageName(dockerfileBytes)`, a hash of the
Dockerfile's content. A hosted run that starts in another image fails at once
with `ImageRequiredError`, and the host runs it again in the right image. A local
run uses your machine, so the call is a no-op.

[Image name](./src/index.ts#symbol=imageName "source")

[Build and publish a container image](../../examples/custom-container-image) ·
[Custom runner images](../../examples/custom-runner-image)
