# CI.image

Use `yield* CI.image(new URL("./Dockerfile", import.meta.url))` at the top of a
workflow to run it in a container built from that Dockerfile, like GitHub's
`runs-on` or a job `container:`. The path resolves from the workflow file.

A path that names no file fails the workflow with `CI.ImageNotFoundError` when it
plans, locally too.

[Signature](./src/index.ts#symbol=image "source")

The image is named after a hash of the Dockerfile and of every file its `COPY`
and `ADD` read from the build context: the Dockerfile's directory. A hosted run
that starts in another image stops at once, and the host runs it again in the
right image: one a host deploy built, or one the run builds from its own checkout
first. A local run uses your machine, so the call only checks the Dockerfile
exists.

## Key the image on your lockfile

Copy the lockfile into the image and fetch its packages there. Put the Dockerfile
beside the lockfile, so the lockfile is in its build context:

[`Dockerfile`](../../examples/image-fanout/project/Dockerfile "source {14-16}")

```ts
yield* CI.image(new URL("../../Dockerfile", import.meta.url))
```

Then install in the run, from the image's store. pnpm only links packages, in
seconds:

```sh
pnpm install --offline --frozen-lockfile --store-dir /pnpm-store
```

| Change | Image |
| --- | --- |
| `pnpm-lock.yaml` | a new one, built in the run |
| Source, `package.json` scripts, anything not copied | the same one, reused |

`pnpm fetch` needs only the lockfile, so a large pnpm workspace does not copy
every `package.json` into the image. Checks that fan out from the checkout each
start from the image and check out for themselves: no workspace snapshot.

[Fan out checks from a lockfile image](../../examples/image-fanout) ·
[Customize a container](../../examples/customize-container) ·
[Use a custom runner image](../../examples/custom-runner-image)
