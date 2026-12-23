# Run parallel checks with dependencies preinstalled

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare`, `@effect-ci/local-container`, `@effect-ci/alchemy-cloudflare`, `@effect-ci/app` are not on npm.

Bake the lockfile's packages into the CI image, then give every check its own
Container: it starts from that image, checks the commit out and installs
offline. No workspace is snapshotted or restored.

The snippets on this page come from this example's files. The output below is
from running them with Docker on a Mac and on Cloudflare.

## Key the image on the lockfile

[`project/Dockerfile`](./project/Dockerfile "source {14-16}")

`pnpm fetch` reads only the lockfile, so the image needs no `package.json` and no
source, even in a big workspace. The image is named after the Dockerfile and the
files it copies from its directory, the build context: a lockfile change names a
new image, and anything else keeps the old one. Put the Dockerfile beside the
lockfile.

## Install from the image in each check

Each check forks from the checkout and installs from the image's store. pnpm
only links packages:

[`src/workflow.ts`](./src/workflow.ts#symbol=install "source")

[`src/workflow.ts`](./src/workflow.ts#symbol=imageFanout "source {11-15}")

The Cloudflare runner (`makeRunner`, with `cache: false`: the image is the
environment) never snapshots an unchanged checkout. One check continues in the
run's Container; every other check starts a fresh Container from the run's image
and checks the commit out itself:

[`src/worker.ts`](./src/worker.ts#symbol=ImageFanoutWorkflow "source")

## Run it locally

With Docker, for any commits of this repository:

```sh
cd examples/image-fanout
node scripts/local.ts c29a3376 8d689cf0 430badec 4c2ab999 603c56c2
```

[`scripts/local.ts`](./scripts/local.ts "source") names each commit's image as
`CI.image` does, builds it only when Docker lacks that name, then runs each check
in its own container from the image, with its own checkout of the commit:

```text
c29a3376: project/Dockerfile + the files it copies → image-c8902f3fc0b1
  image-c8902f3fc0b1: built
    typecheck  passed
    test       passed
    format     passed
    bundle     passed
8d689cf0: project/Dockerfile + the files it copies → image-c8902f3fc0b1
  image-c8902f3fc0b1: reused, Docker has it
    format     failed (1)
430badec: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: built
4c2ab999: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: reused, Docker has it
603c56c2: project/Dockerfile + the files it copies → image-c8902f3fc0b1
  image-c8902f3fc0b1: reused, Docker has it
```

`8d689cf0` changed the source without formatting it, so its `format` check fails.
Remove the images with `docker image rm effect-ci-local/image-c8902f3fc0b1
effect-ci-local/image-f4f9f8a1a552`.

## A lockfile change builds a new image

Five commits of this example, in order. Only the commits that change
`pnpm-lock.yaml` change the image, locally and on Cloudflare alike:

| Commit | Change | Image | Image step on Cloudflare |
| --- | --- | --- | --- |
| `c29a3376` | this example | `image-c8902f3fc0b1` | built in a run |
| `8d689cf0` | source only | `image-c8902f3fc0b1` | reused |
| `430badec` | add `zod` | `image-f4f9f8a1a552` | built in a run |
| `4c2ab999` | prettier | `image-f4f9f8a1a552` | reused |
| `603c56c2` | drop `zod` | `image-c8902f3fc0b1` | reused |

## Run it on Cloudflare

Deploy the runner Worker to your own account, then run the checks for a commit
that is on GitHub:

```sh
cd examples/image-fanout
pnpm exec alchemy deploy --stage effect-ci-image-fanout
node scripts/run.ts <commit-sha>
```

[`scripts/run.ts`](./scripts/run.ts "source") names the image from that commit's
files, builds it in a run when the registry lacks it (the host's own `docker
build` and push steps), then runs the checks in it:

```text
$ node scripts/run.ts 430badec2a2dc2cf803a503f690833900ec86c01
430badec: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: not in the registry, building it in a run
  image-f4f9f8a1a552: built, pushed and prepared

$ node scripts/run.ts 4c2ab999a2da6a1f21faaf855fdb407e4b8c2f8b
4c2ab999: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: reused, already in the registry
```

A check that forks from a workspace an action changed (here `install`) still
forks from a snapshot: only the unchanged checkout is reproduced by a checkout.
To keep a durable snapshot after every action anyway, set
`workspaceSnapshots: "every-action"`.
