#!/bin/sh
# Builds a shipped tracer with our own fspy: vite-task's (MIT, see fspy.LICENSE) with fspy.patch on it, which also
# reports where each link a command makes or moves leads.
#   sh build.sh linux-x64      in Docker, for glibc 2.31 and later
#   sh build.sh linux-arm64    the same, for Docker on an Apple silicon Mac (not shipped; point EFFECT_CI_TRACE at it)
#   sh build.sh darwin-arm64   on a Mac, with rust-toolchain.toml's Rust
set -eu
cd "$(dirname "$0")"
commit=1411dfa45bea832a8b90e1677d76b5d3f90f7aa5 rust=nightly-2026-12-15 source=target/vite-task
if [ "$(cat $source/.patched 2>/dev/null)" != "$commit $(cksum < fspy.patch)" ]; then
  rm -rf $source && git init -q $source
  git -C $source fetch -q --depth 1 https://github.com/voidzero-dev/vite-task $commit
  git -C $source checkout -q FETCH_HEAD
  git -C $source apply ../../fspy.patch
  echo "$commit $(cksum < fspy.patch)" > $source/.patched
fi
# No path of the machine that built it ends up in a binary.
flags='--remap-path-prefix=$PWD=/trace --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo'
case $1 in
  linux-x64) target=x86_64-unknown-linux-gnu ;;
  linux-arm64) target=aarch64-unknown-linux-gnu ;;
  darwin-arm64) target=aarch64-apple-darwin ;;
  *) echo "usage: build.sh linux-x64|linux-arm64|darwin-arm64" >&2; exit 2 ;;
esac
build="RUSTFLAGS=\"$flags\" cargo build --locked --release -Z bindeps --target $target"
case $1 in
  darwin-*) sh -c "$build" ;;
  *)
    docker build -t effect-ci-trace-build - <<DOCKER
FROM debian:bullseye
RUN sed -i 's/deb.debian.org/archive.debian.org/' /etc/apt/sources.list && apt-get -o Acquire::Check-Valid-Until=false update -qq && apt-get install -yqq curl ca-certificates gcc libc6-dev gcc-x86-64-linux-gnu gcc-aarch64-linux-gnu >/dev/null
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain $rust -t x86_64-unknown-linux-gnu -t aarch64-unknown-linux-gnu -t x86_64-unknown-none -t aarch64-unknown-none-softfloat
ENV PATH=/root/.cargo/bin:/usr/local/bin:/usr/bin:/bin CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
DOCKER
    docker run --rm -v "$PWD:/src" -w /src effect-ci-trace-build sh -c "$build" ;;
esac
built=target/$target/release/effect-ci-trace
case $1 in
  linux-arm64) echo "$PWD/$built" ;;
  *) cp $built ../effect-ci/trace/$1/effect-ci-trace ;;
esac
case $1 in darwin-*) codesign -s - -f ../effect-ci/trace/$1/effect-ci-trace ;; esac
