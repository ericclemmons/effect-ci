# Add system tools to your CI image

Add an operating-system package, here ImageMagick, to the image your workflow
runs in. Write it once in a Dockerfile; the Effect CI host and `effect-ci run`
both build that Dockerfile, so no action installs anything at run time.

The snippets on this page come from this example's files, which CI runs end to
end.

## Write the Dockerfile

Create `.agents/Dockerfile`. Start from the host's Node.js image and install the
package with `apt-get`:

[`.agents/Dockerfile`](./.agents/Dockerfile "source {6}")

## Name it from the workflow

Create `.agents/ci.ts`. `CI.image` runs the workflow in that image on an Effect
CI host. The `local` export builds the same Dockerfile for `effect-ci run`'s
local container:

[`.agents/ci.ts`](./.agents/ci.ts "source {8,16}")

The `import.meta.url` check keeps the workflow loadable in a Cloudflare Worker
runner, which has no `import.meta.url` and names its container image itself.

## Use the tool

Create `.agents/ci/actions.ts`. The action only uses the tool; it does not
install it:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyImageMagick "source")

## Run it

With Docker running:

```console
$ cd examples/system-package
$ effect-ci run
#6 naming to docker.io/effect-ci/image-a251098411bd:latest done
Version: ImageMagick 7.1.1-43 Q16 x86_64 22550 https://imagemagick.org
Copyright: (C) 1999 ImageMagick Studio LLC

CI execution summary: effect-ci-system-package-fixture
Environment: local-container

✓ checkout
✓ verify imagemagick depends on checkout
```

The first run builds `effect-ci/image-<hash>`, named after the Dockerfile's
content like the host's image. Later runs reuse it until the Dockerfile changes.
On a host, an unchanged Dockerfile keeps its image; a pull request that edits it
runs in the new image. See [Customize a container](../customize-container).

## Compare with GitHub Actions

A GitHub-hosted runner cannot build its own image for a job, so each run
installs the package with `sudo`:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L15-L18 "source")
