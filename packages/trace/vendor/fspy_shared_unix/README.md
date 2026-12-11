# fspy_shared_unix (vendored)

Common code shared by `fspy` (run in the supervisor process) and `fspy_preload_unix` (run in target processes, macOS/Linux only).

Vendored from [voidzero-dev/vite-task@bcc8e12](https://github.com/voidzero-dev/vite-task/tree/bcc8e1207e0a2365c65da29674a966fbedbe4cdf/crates/fspy_shared_unix) and patched in by `packages/trace/Cargo.toml`. One change, in `src/elf.rs` and `src/spawn/linux/mod.rs`:

On Linux, fspy traces a program linked to glibc with `LD_PRELOAD`, which sees only the calls that go through libc. Bun (Zig) and Go make their own syscalls, so a traced `bun test` recorded none of the files it read. A program with a `.bun` or `.go.buildinfo` section is now traced with seccomp instead, as a static program is. Its children inherit the seccomp filter.
