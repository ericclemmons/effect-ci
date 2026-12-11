# CI.Toolchain

Use a toolchain when a project selects a runtime or task runner. The capability
reads configuration from its workspace; the host must supply the required
installer and command environment.

## Mise

`CI.Toolchain.mise(workspace)` reads `mise.toml`, `.mise.toml`, or `.tool-versions`.
It supplies `install({ locked? }?)` and `exec(command)`. Missing configuration
fails with `ToolchainError`. Mise must already be available on the runner.

[Install configured runtimes](../../examples/mise-toolchain/.cloudflare/ci/actions.ts#symbol=installToolchain "source")

[Mise](../../examples/mise-toolchain)

## Node

`CI.Toolchain.node(workspace)` reads `.node-version`, `.nvmrc`, then
`package.json#devEngines.runtime`. It supplies `install()` and `exec(command)`
through Mise. Missing or invalid version configuration fails with `ToolchainError`.

[Install the selected Node version](../../examples/node-version/.cloudflare/ci/actions.ts#symbol=installNode "source")

[Node](../../examples/node-version)

## Turbo

`CI.Toolchain.turbo(workspace)` supplies `tags(...)` for the experimental native
graph adapter. It expands tagged tasks during execution and keeps Turbo's task
hashing and cache behavior. Ordinary planning does not expand that graph.
A runner that starts a workspace per revision (Cloudflare, the file-snapshot
runner) runs one action per task. A runner with one workspace (no runner, a local
container, or a workflow inside one host Container) runs the planned tasks there
with Turbo's own scheduler, in one action, and takes no snapshot.

[Run tagged tasks](../../examples/turbo-distributed/.cloudflare/ci/workflow.ts#symbol=default "source")

[Turbo](../../examples/turbo-distributed)

## Package managers

Zero-config CI detects the package manager with `CI.packageManagerOf(workspace)`
from `package.json#packageManager` or a lockfile, then runs its
`CI.lockedInstall` command. `CI.fromPackageJson(manifest)` turns package scripts
into selectable actions. An authored workflow names its own install.

[Locked installs](./src/index.ts#symbol=lockedInstall "source")
