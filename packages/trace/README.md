# effect-ci-trace

`effect-ci-trace <out.json> <program> [args…]` runs a program under [fspy](https://github.com/voidzero-dev/vite-task) and writes the files it read and wrote. `packages/ci/src/trace.ts` uses it to cache commands.

- A folder the program made (`mkdir`) counts as a write, like a file it wrote: a fresh checkout doesn't have it, so it can't be an input.
- On Linux, fspy traces a program linked to glibc with `LD_PRELOAD`, which only sees calls that go through libc. Bun and Go make their own syscalls, so this crate patches fspy ([`vendor/fspy_shared_unix`](./vendor/fspy_shared_unix/README.md)) to trace them with seccomp instead.

The `effect-ci` npm package ships prebuilt binaries in `packages/effect-ci/trace/<platform>-<arch>/`, for `darwin-arm64` and `linux-x64` only. Rebuild them after changing this crate:

```sh
# macOS (darwin-arm64). With rustup, rust-toolchain.toml picks the nightly. With Homebrew's stable
# cargo, enable the one nightly feature fspy needs instead:
#   RUSTC_BOOTSTRAP=1 RUSTFLAGS="-Zcrate-attr=feature(c_variadic)" cargo build --release
cargo build --release
cp target/release/effect-ci-trace ../effect-ci/trace/darwin-arm64/ && strip ../effect-ci/trace/darwin-arm64/effect-ci-trace && codesign -s - -f ../effect-ci/trace/darwin-arm64/effect-ci-trace

# linux-x64 (in Docker; needs nightly and -Z bindeps, set by rust-toolchain.toml and .cargo/config.toml)
docker run --rm --platform linux/amd64 -v "$PWD":/src -w /src -e CARGO_TARGET_DIR=/src/target/linux-amd64 rust:1 sh -c 'cargo build --release && strip target/linux-amd64/release/effect-ci-trace'
cp target/linux-amd64/release/effect-ci-trace ../effect-ci/trace/linux-x64/

# linux-arm64, for Docker on an Apple silicon Mac (not shipped; point EFFECT_CI_TRACE at it)
docker run --rm --platform linux/arm64 -v "$PWD":/src -w /src -e CARGO_TARGET_DIR=/src/target/linux-arm64 rust:1 sh -c 'cargo build --release && strip target/linux-arm64/release/effect-ci-trace'
```

Set `EFFECT_CI_TRACE` to use a different binary.
