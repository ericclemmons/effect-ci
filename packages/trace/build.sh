#!/bin/sh
# Builds a shipped tracer with our own fspy: vite-task's (MIT, see fspy.LICENSE) with fspy.patch on it, which also
# reports where each link a command makes or moves leads.
#   sh build.sh darwin-arm64              on a Mac, with rust-toolchain.toml's Rust
#   sh build.sh linux-x64|linux-arm64     on Debian 11, for glibc 2.31 and later: .github/workflows/tracer-build.yml
set -eu
cd "$(dirname "$0")"
commit=1411dfa45bea832a8b90e1677d76b5d3f90f7aa5 source=target/vite-task
if [ "$(cat $source/.patched 2>/dev/null)" != "$commit $(cksum < fspy.patch)" ]; then
  rm -rf $source && git init -q $source
  git -C $source fetch -q --depth 1 https://github.com/voidzero-dev/vite-task $commit
  git -C $source checkout -q FETCH_HEAD
  git -C $source apply ../../fspy.patch
  echo "$commit $(cksum < fspy.patch)" > $source/.patched
fi
# No path of the machine that built it ends up in a binary.
flags="--remap-path-prefix=$PWD=/trace --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
case $1 in
  linux-x64) target=x86_64-unknown-linux-gnu ;;
  linux-arm64) target=aarch64-unknown-linux-gnu ;;
  darwin-arm64) target=aarch64-apple-darwin ;;
  *) echo "usage: build.sh linux-x64|linux-arm64|darwin-arm64" >&2; exit 2 ;;
esac
RUSTFLAGS="$flags" cargo build --locked --release -Z bindeps --target $target
built=target/$target/release/effect-ci-trace
case $1 in
  linux-arm64) echo "$PWD/$built" ;;
  *) cp $built ../effect-ci/trace/$1/effect-ci-trace ;;
esac
case $1 in darwin-*) codesign -s - -f ../effect-ci/trace/$1/effect-ci-trace ;; esac
