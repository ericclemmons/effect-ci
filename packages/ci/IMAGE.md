# CI.Image

Use `yield* CI.Image(new URL("./Dockerfile", import.meta.url))` at the top of a
workflow to run it in a container built from that Dockerfile, like GitHub's
`runs-on` or a job `container:`. The path resolves from the workflow file; a
missing Dockerfile fails the plan with `CI.ImageNotFoundError`, locally too.

[Signature](./src/index.ts#symbol=Image "source")

The image is named `CI.imageName(dockerfileBytes)`, a hash of the Dockerfile's
content. A hosted run that starts in another image fails at once with
`CI.ImageRequiredError`, and the host runs it again in the right image: one a
host deploy built, or one this run builds from its own checkout first. A local
run uses your machine, so the call only checks the Dockerfile exists.

[Image name](./src/index.ts#symbol=imageName "source")

[Customize a container](../../examples/customize-container) ·
[Custom runner images](../../examples/custom-runner-image)
