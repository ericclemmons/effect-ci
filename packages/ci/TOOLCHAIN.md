# CI.Toolchain

Use a toolchain when a project selects a runtime or task runner. The capability
reads configuration from its workspace; the host must supply the required
installer and command environment.

## Mise

`CI.Toolchain.mise(workspace)` reads `mise.toml`, `.mise.toml`, or `.tool-versions`.
It supplies `install({ locked? }?)` and `exec(command)`. Missing configuration
fails with `ToolchainError`. Mise must already be available on the runner.

[Install configured runtimes](../../examples/mise-toolchain/.agents/ci/actions.ts#symbol=installToolchain "source")

[Mise](../../examples/mise-toolchain)

## Node

`yield* CI.Toolchain.node(workspace)` installs the selected Node.js through Mise
and returns a ready `NodeToolchain`. `node.exec(command)` runs in `node.workspace`,
the result of installation. Keep the handle inside the action. Planning records
the installation without running it. An installation failure stops the action.

[Test with the project's Node.js version](../../examples/node-version/.agents/ci/actions.ts#symbol=test "source")

For read-only inspection, `yield* CI.Toolchain.resolveNode(workspace)` returns
the requested version string without invoking Mise. Both calls read
`.node-version`, `.nvmrc`, then `package.json#devEngines.runtime`. Missing or
invalid version configuration fails with `ToolchainError`.

**Migration:** remove `yield* node.install`. Use `node.workspace` where you
previously used its result. Replace version-only lookups with `resolveNode`.

[Node](../../examples/node-version)

## Turbo

`CI.Toolchain.turbo(workspace)` supplies `tags(...)` for the experimental native
graph adapter. It expands tagged tasks during execution and keeps Turbo's task
hashing and cache behavior. Ordinary planning does not expand that graph.
A runner that starts a workspace per revision (Cloudflare, the file-snapshot
runner) runs one action per task. A runner with one workspace (no runner, a local
container, or a workflow inside one host Container) runs the planned tasks there
with Turbo's own scheduler, in one action, and takes no snapshot.

[Run tagged tasks](../../examples/turbo-distributed/.agents/ci.ts#symbol=turboCI "source")

[Turbo](../../examples/turbo-distributed)

## Package managers

Zero-config CI detects the package manager with `CI.packageManagerOf(workspace)`
from `package.json#packageManager` or a lockfile, then runs its
`CI.lockedInstall` command. A project without dependencies needs neither: nothing
is installed. `CI.fromPackageJson(manifest)` turns package scripts
into selectable actions; import `package.json`, and a misspelled script is a type error. An authored workflow names its own install.

[Locked installs](./src/index.ts#symbol=lockedInstall "source")
