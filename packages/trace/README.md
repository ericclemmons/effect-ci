# effect-ci-trace

`effect-ci-trace <out.json> <program> [args…]` runs a program under [fspy](https://github.com/voidzero-dev/vite-task) and writes the files it read and wrote. `packages/ci/src/trace.ts` uses it to cache commands.

The `effect-ci` npm package ships prebuilt binaries in `packages/effect-ci/trace/<platform>-<arch>/`, for `darwin-arm64` and `linux-x64` only. Rebuild them after changing this crate:

```sh
# macOS (darwin-arm64)
cargo build --release
cp target/release/effect-ci-trace ../effect-ci/trace/darwin-arm64/ && strip ../effect-ci/trace/darwin-arm64/effect-ci-trace && codesign -s - -f ../effect-ci/trace/darwin-arm64/effect-ci-trace

# linux-x64 (in Docker; needs nightly and -Z bindeps, set by rust-toolchain.toml and .cargo/config.toml)
docker run --rm --platform linux/amd64 -v "$PWD":/src -w /src rust:1 sh -c 'cargo build --release && strip target/release/effect-ci-trace'
```

Set `EFFECT_CI_TRACE` to use a different binary.
