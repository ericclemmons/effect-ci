# Reuse command results when files they read haven’t changed

effect-ci runs each `workspace.exec` command under a tracer
([`effect-ci-trace`](../../packages/trace/README.md), built on fspy) and stores
its result by the files the trace saw. The next run can replay it while those files
are unchanged, even in a fresh checkout. Nobody declares the inputs.

> [!NOTE]
> This is a prototype: reuse can miss a changed input. Where a wrong reuse would matter,
> run with `--force` or pipe the step through `CI.always`.

Two commands show the two ways a trace can go wrong:

- **A folder the command makes is its output, not its input.** `build.mjs` makes
  `out/logs/`, like a cargo build script makes `target/…/out`. A fresh checkout
  doesn't have that folder. If it counted as an input, the build would never hit.
- **A file the command reads is an input.** `bun test` reads
  `src/greeting.ts` through Bun's module loader. If the trace missed it, a change
  there would replay a stale pass.

## The workflow

[`.agents/ci.ts`](./.agents/ci.ts#symbol=build "source")

[`build.mjs`](./build.mjs "source")

[`.agents/ci.ts`](./.agents/ci.ts#symbol=test "source")

[`src/greeting.test.ts`](./src/greeting.test.ts "source")

`bunfig.toml` keeps `bun test` to `src/`, so it doesn't also run the Node.js
[verification test](#test-it):

[`bunfig.toml`](./bunfig.toml "source")

On an Effect CI host, the workflow runs in an image with Bun:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=checks "source")

[`.agents/ci.ts`](./.agents/ci.ts#symbol=default "source")

[`.agents/Dockerfile`](./.agents/Dockerfile "source")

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
`LD_PRELOAD`, and Bun makes its own syscalls. fspy now traces Linux programs
with seccomp.

## Test it

```sh
node --test examples/traced-cache/verification/traced-cache.test.ts
```

[`verification/traced-cache.test.ts`](./verification/traced-cache.test.ts "source")

The test copies this example into a new Git repository and runs the real CLI.
It skips the Bun case without `bun` on `PATH`.

## A command that can't run traced

The tracer can't start inside another trace, and Vite+ 1.9 and earlier can't
start a cached task inside one. effect-ci runs a cached `vp run` or `vpr` with
those versions untraced from the first run. Declare any other such command with
`{ trace: false }`, like this repository's own tests, which start effect-ci and
its tracer:

[`.agents/ci.ts`](../../.agents/ci.ts#symbol=tests "source")

It runs on every run, untraced, and its step never replays from an earlier one.
On an effect-ci host, a step that depends on it doesn't run it again if it
passed in the same run and left no files behind. `-v` says why:

```console
[test 1 of 6] node scripts/test.ts 1/6: not cached (untraceable): the workflow runs it with trace: false
```

A command that breaks under the tracer without saying so fails once. That
failure stands, and the next run with the same program and tracer runs it
untraced (`not cached (untraceable)`). An upgrade of either traces it again.

## What this proves, and what it doesn't

Proven: on macOS (arm64) and in Docker on Linux (arm64), with `effect-ci run`.

Not proven: Bun on Linux x64. In Docker on a Mac, linux/amd64 runs under
Rosetta, which can't install fspy's seccomp filter. There `bun test` still runs
and passes, but isn't cached (`not cached: could not install seccomp filter for
/usr/local/bin/bun`). The `build` case
passes there.
