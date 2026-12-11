# Cache commands by the files they read

effect-ci runs each `workspace.exec` command under a tracer
([`effect-ci-trace`](../../packages/trace/README.md), built on fspy) and stores
its result by the files the command read. The next run replays it while every one
of those files is unchanged, even in a fresh checkout. Nobody declares the inputs.

Two commands show the two ways a trace can go wrong:

- **A folder the command makes is its output, not its input.** `build.mjs` makes
  `out/logs/`, like a cargo build script makes `target/…/out`. A fresh checkout
  doesn't have that folder. If it counted as an input, the build would never hit.
- **Every file the command reads is an input.** `bun test` reads
  `src/greeting.ts` through Bun's module loader. If the trace missed it, a change
  there would replay a stale pass.

## The workflow

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts#symbol=build "source")

[`build.mjs`](./build.mjs "source")

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts#symbol=test "source")

[`src/greeting.test.ts`](./src/greeting.test.ts "source")

`bunfig.toml` keeps `bun test` to `src/`, so it doesn't also run the Node.js
[verification test](#test-it):

[`bunfig.toml`](./bunfig.toml "source")

On an Effect CI host, the workflow runs in an image with Bun:

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts#symbol=default "source")

[`.cloudflare/ci/Dockerfile`](./.cloudflare/ci/Dockerfile "source")

## Run it

A CI runner starts from a fresh checkout and restores `.effect-ci/cache`.
`git clean -fdx -e .effect-ci` does the same here:

```sh
cd examples/traced-cache
effect-ci run build -v
git clean -fdx -e .effect-ci
effect-ci run build -v
```

On macOS (arm64), with `bun test` too:

[`data/darwin-run.txt`](./data/darwin-run.txt "source")

The same in Docker on Linux (arm64):

[`data/linux-run.txt`](./data/linux-run.txt "source")

- The second `build` hits and brings back `out/greeting.txt` and the empty
  `out/logs/`.
- `bun test` hits in a fresh checkout and misses once `src/greeting.ts` changes.

Before this fix, the second `build` missed with `'out/logs' changed`. On Linux,
`bun test` recorded none of the files Bun read: fspy watched Bun through
`LD_PRELOAD`, and Bun makes its own syscalls.

## Test it

```sh
node --test examples/traced-cache/verification/traced-cache.test.ts
```

[`verification/traced-cache.test.ts`](./verification/traced-cache.test.ts "source")

The test copies this example into a new Git repository and runs the real CLI.
It skips the Bun case without `bun` on `PATH`.

## What this proves, and what it doesn't

Proven: on macOS (arm64) and in Docker on Linux (arm64), with `effect-ci run`.

Not proven: Bun on Linux x64. In Docker on a Mac, linux/amd64 runs under
Rosetta, which can't install fspy's seccomp filter. There `bun test` still runs
and passes, but isn't cached (`not cached: could not install seccomp filter for
/usr/local/bin/bun`). That fallback never gives a false hit. The `build` case
passes there.
