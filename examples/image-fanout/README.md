# Run parallel checks with dependencies preinstalled

Bake the lockfile's packages into the CI image, then give every check its own
Container: it starts from that image, checks the commit out and installs
offline, in seconds. No workspace is snapshotted or restored.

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

[`src/workflow.ts`](./src/workflow.ts#symbol=imageFanout "source {12-16}")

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
  image-c8902f3fc0b1: built in 92.7s
    typecheck  passed in 13.9s
    test       passed in 13.6s
    format     passed in 13.3s
    bundle     passed in 16.4s
8d689cf0: project/Dockerfile + the files it copies → image-c8902f3fc0b1
  image-c8902f3fc0b1: reused, Docker has it
    format     failed (1) in 12.2s
430badec: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: built in 45.9s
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
| `c29a3376` | this example | `image-c8902f3fc0b1` | built in a run: 115s |
| `8d689cf0` | source only | `image-c8902f3fc0b1` | reused |
| `430badec` | add `zod` | `image-f4f9f8a1a552` | built in a run: 131s |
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
  image-f4f9f8a1a552: built, pushed and prepared in 131s

$ node scripts/run.ts 4c2ab999a2da6a1f21faaf855fdb407e4b8c2f8b
4c2ab999: project/Dockerfile + the files it copies → image-f4f9f8a1a552
  image-f4f9f8a1a552: reused, already in the registry
```

## Compare with a shared install and snapshots

The same commit, image, instance size (`standard-4`) and commands. `--shape
snapshot` installs once, snapshots the installed workspace (349 MB of
`node_modules`) and forks every other check from that snapshot:

```text
$ node scripts/run.ts c29a3376af7405df3d25bf4ee545de9edd0f37e7 --shape image
  complete in 7.3s
    Container run
         2.3s  checkout
         2.0s  run pnpm install --offline … && pnpm typecheck (input: checkout)
    Container :step=test
         2.1s  fork: start from the image, own checkout
         1.4s  run pnpm install --offline … && pnpm test (input: checkout)
    Container :step=format
         2.2s  fork: start from the image, own checkout
         0.7s  run pnpm install --offline … && pnpm format (input: checkout)
    Container :step=bundle
         2.1s  fork: start from the image, own checkout
         2.1s  run pnpm install --offline … && pnpm bundle (input: checkout)

$ node scripts/run.ts c29a3376af7405df3d25bf4ee545de9edd0f37e7 --shape snapshot
  complete in 20.0s
    Container run
         2.6s  checkout
         0.5s  run pnpm install --offline … (input: checkout)
         6.8s  snapshot install-workspace
         1.6s  run pnpm typecheck (input: snapshot 255879a8)
    Container :step=test
         8.9s  run pnpm test (input: snapshot 255879a8)
    Container :step=format
         0.6s  run pnpm format (input: snapshot 255879a8)
    Container :step=bundle
         5.3s  run pnpm bundle (input: snapshot 255879a8)
```

| Shape | Runs (warm image) |
| --- | --- |
| `image`: each check checks out and installs offline | 7.4s, 7.3s, 9.1s |
| `snapshot`: shared install, forks restore its snapshot | 19.8s, 20.0s, 22.4s |

The snapshot shape pays for the snapshot once and a restore in each fork. A fork
that checks out in the image pays a Container start and a shallow fetch (about
2s) and an offline install (under 1s). The runs' records are in
[`results/`](./results).

A check that forks from a workspace an action changed (here `install`) still
forks from a snapshot: only the unchanged checkout is reproduced by a checkout.
To keep a durable snapshot after every action anyway, set
`workspaceSnapshots: "every-action"`.
