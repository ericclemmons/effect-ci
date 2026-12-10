# CI.image

Use `yield* CI.image(new URL("./Dockerfile", import.meta.url))` at the top of a
workflow to run it in a container built from that Dockerfile, like GitHub's
`runs-on` or a job `container:`. The path resolves from the workflow file.

A path that names no file fails the workflow with `CI.ImageNotFoundError` when it
plans, locally too.

[Signature](./src/index.ts#symbol=image "source")

The image is named after a hash of the Dockerfile's content. A hosted run that
starts in another image stops at once, and the host runs it again in the right
image: one a host deploy built, or one the run builds from its own checkout
first. A local run uses your machine, so the call only checks the Dockerfile
exists.

[Customize a container](../../examples/customize-container) ·
[Use a custom runner image](../../examples/custom-runner-image)
