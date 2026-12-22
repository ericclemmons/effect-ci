# effect-ci-trace

`effect-ci-trace <out.json> <program> [args…]` runs a program under [fspy](https://github.com/voidzero-dev/vite-task) and writes the files it read and wrote. `packages/ci/src/trace.ts` uses it to cache commands.

- On macOS, the system keeps the tracer out of its own programs (`/usr/bin/git`, `grep`) and of any signed with the hardened runtime (Turborepo's). Each program that starts is recorded, and each one the tracer is in reports itself. When one that did start didn't, the trace is `incomplete` and names it, and the command isn't cached.
- A folder the program made (`mkdir`) counts as a write, like a file it wrote: a fresh checkout doesn't have it, so it can't be an input.
- On Linux, fspy runs programs (glibc, musl, static, Bun, Go) through its own launcher and traps file system syscalls with seccomp. Where seccomp is unavailable, such as x86-64 Docker under Rosetta, the trace reports `incomplete` and the command isn't cached.
- Each link the program makes or moves is reported with where it leads (`links`), and each other move with both its paths (`moves`): a link is often gone by the time anyone looks. fspy doesn't report those, so ours has `fspy.patch` on it. fspy is part of vite-task, MIT licensed: `fspy.LICENSE`.
- With `EFFECT_CI_TRACE_GIT` set, as a host sets it, what a `git` command read in a `.git` folder is reported apart (`git`), with that command and the names of the variables that steer it. A check that only asked for its origin or its branch then doesn't depend on the commit (`gitQuestions` in `packages/ci/src/git-inputs.ts`). Without it those reads are in `reads`, like any other. Linux only.
- `effect-ci-trace --end-leftovers <out.json> <program>` is how a host runs it: every process the program leaves behind is ended before the trace is written, whatever it did to hide (`setsid`, an empty environment), because one that lived on could change the trace. If one can't be ended, the program counts as failed (exit 127). Output may still arrive for 5 seconds after the program exits. Without the flag they live on: a step on a laptop may start a server for its next command, and only that machine's own runs use the trace. macOS ignores the flag. `--untraced <program>` ends them too, without a trace (Linux).

The `effect-ci` npm package ships prebuilt binaries in `packages/effect-ci/trace/<platform>-<arch>/`, for `darwin-arm64` and `linux-x64` only. Rebuild them after changing this crate:

```sh
# macOS, on a Mac with rust-toolchain.toml's Rust
sh build.sh darwin-arm64

# Linux, in Docker
sh build.sh linux-x64

# For Docker on an Apple silicon Mac (not shipped; point EFFECT_CI_TRACE at it)
sh build.sh linux-arm64
```

`.github/workflows/tracer.yml` runs the shipped linux-x64 one in Debian 11, 12 and 13, and Alpine, where it can't start and commands run without it.

Set `EFFECT_CI_TRACE` to use a different binary.
