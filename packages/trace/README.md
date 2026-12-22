# effect-ci-trace

`effect-ci-trace <out.json> <program> [args…]` runs a program under [fspy](https://github.com/voidzero-dev/vite-task) and writes the files it read and wrote. `packages/ci/src/trace.ts` uses it to cache commands.

- A folder the program made (`mkdir`) counts as a write, like a file it wrote: a fresh checkout doesn't have it, so it can't be an input.
- On Linux, fspy runs programs (glibc, musl, static, Bun, Go) through its own launcher and traps file system syscalls with seccomp. Where seccomp is unavailable, such as x86-64 Docker under Rosetta, the trace reports `incomplete` and the command isn't cached.
- `effect-ci-trace --end-leftovers <out.json> <program>` is how a host runs it: every process the program leaves behind is ended before the trace is written, whatever it did to hide (`setsid`, an empty environment), because one that lived on could change the trace. If one can't be ended, the program counts as failed (exit 127). Output may still arrive for 5 seconds after the program exits. Without the flag they live on: a step on a laptop may start a server for its next command, and only that machine's own runs use the trace. macOS ignores the flag. `--untraced <program>` ends them too, without a trace (Linux).
- Stable Rust builds it: the fspy dependency is a `prebuilt-<commit>` tag of vite-task, whose build script downloads the preload library for the target instead of building it with nightly `-Z bindeps`.

The `effect-ci` npm package ships prebuilt binaries in `packages/effect-ci/trace/<platform>-<arch>/`, for `darwin-arm64` and `linux-x64` only. Rebuild them after changing this crate:

```sh
# macOS (darwin-arm64). rust-toolchain.toml picks stable Rust 1.100.1 (fspy needs at least 1.100).
cargo build --release
cp target/release/effect-ci-trace ../effect-ci/trace/darwin-arm64/ && strip ../effect-ci/trace/darwin-arm64/effect-ci-trace && codesign -s - -f ../effect-ci/trace/darwin-arm64/effect-ci-trace

# linux-x64, in Docker on Debian 11: a program built against a newer glibc doesn't start on an older one
docker run --rm --platform linux/amd64 -v "$PWD":/src -w /src -e CARGO_TARGET_DIR=/src/target/linux-amd64 buildpack-deps:bullseye sh -c 'curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1 && . $HOME/.cargo/env && cargo build --release --locked && strip target/linux-amd64/release/effect-ci-trace'
cp target/linux-amd64/release/effect-ci-trace ../effect-ci/trace/linux-x64/

# linux-arm64, for Docker on an Apple silicon Mac (not shipped; point EFFECT_CI_TRACE at it)
docker run --rm --platform linux/arm64 -v "$PWD":/src -w /src -e CARGO_TARGET_DIR=/src/target/linux-arm64 rust:1.100.1 sh -c 'cargo build --release && strip target/linux-arm64/release/effect-ci-trace'
```

`.github/workflows/tracer.yml` runs the shipped linux-x64 one in Debian 11, 12 and 13, and Alpine, where it can't start and commands run without it.

Set `EFFECT_CI_TRACE` to use a different binary.
