# CI.Workspace

A workspace carries a project directory and, when the runner supports it, a
revision. Use its methods so local and hosted runners can supply the same file
and command operations. Passing a workspace from one action to another preserves
its dependency lineage.

[Run the local example](../../examples/workspace)

## exec

`workspace.exec(command)` runs a command. Locally, effect-ci records the files
each command read and wrote. A step whose recorded inputs are unchanged since its last
passing run can replay as a whole: it restores the files, prints each command's
output and returns the same value, without running a command or resolving its
`CI.env` secrets. A value it gets from another step is an input too: another version
from `version` runs `publish` again. So is a file `ci.ts` or a file it
imports reads with `node:fs`. Use `--force` or [`CI.always`](./ALWAYS.md) where a missed input would
matter. An approval is its own step: it counts as approved again when
everything before it replayed and the same request was approved before.

```ts
export const build = CI.step("build", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  return yield* workspace.exec("mkdir -p dist && cp src/app.js dist/app.js && echo built dist/app.js")
})

export const deploy = CI.step("deploy", function* () {
  const output = yield* build
  const approval = yield* CI.Approval

  yield* approval.request({ title: "Ship it?", summary: "Build passed." })
  return yield* output.exec("node deploy.mjs")
})
```

A deploy can replay until the build output changes (`-v` shows each decision):

```console
$ EFFECT_CI_APPROVAL=approved ci run -v
[build] cache miss, no previous run
built dist/app.js
[deploy] cache miss, no previous run
deployed v1
✓ build
✓ Ship it? depends on build
✓ deploy if approved
$ ci run -v
[build] mkdir -p dist && cp src/app.js dist/app.js && echo built dist/app.js ⚡ cached
built dist/app.js
✓ Ship it? ⚡ previously approved
[deploy] node deploy.mjs ⚡ cached
deployed v1
✓ build ⚡ reused
✓ Ship it? ⚡ previously approved depends on build
✓ deploy ⚡ reused if approved
$ echo v2 > src/app.js
$ ci run -v
[build] cache miss, 'src/app.js' changed
built dist/app.js
Error [CI_APPROVAL_UNAVAILABLE]: deploy waits for approval: Ship it?
  Build passed.
```

The key is the step's id and source, the workflow file and every local file it
imports, and the `CLOUDFLARE_*`, `VITE_*` and `NODE_ENV` variables. Editing any
imported helper runs every step again. A Cloudflare credential (a
`CLOUDFLARE_*` name ending in `TOKEN`, `SECRET`, `PASSWORD` or `KEY`) counts by
its name and `CLOUDFLARE_ACCOUNT_ID`, never its value: a rotated token for the
same account replays. With a credential set and no `CLOUDFLARE_ACCOUNT_ID`, the
account is unknown and no step replays. A step replays only when every command it ran was traced:
a step that installs dependencies (writes `node_modules`; `npm ci` can be skipped,
see [CI.workspace](#yield-ciworkspace)), runs a Vite+ package script
(Vite+ caches those itself) or runs a command with `{ trace: false }`
always runs, and so does an approval after it. A step that runs no command, such
as a checkout-only step, is reused while its source, the workflow's imports, the
keyed variables, the checked-out commit and the working tree all match; a new
commit asks the approval after it again. One that only resolves `CI.env` or
`CI.secret` always runs. A replayed
step still registers its rollback. `ci run --force` runs every step, approvals
included.

The cache never keeps a secret. A file that a command with a secret wrote may
hold it, also after a move, in a later run or after a killed one. A step that
reads such a file runs every time and says which:

```
[test] cat dist/config.js: not cached: 'dist/config.js' may hold a secret: a command given a secret wrote it
```

Commit the file, or write it again without the secret, and the step is reused.

A step also runs every time when nothing says what it depends on, and says why:

```
publish: not cached: ci.ts ran 'git describe' itself, so what that read isn't known
publish: not cached: it uses 'version', which ci.ts changes while it runs. Return the value from a step instead
```

Run the command with `workspace.exec` in a step and return what the next step needs.

## yield* CI.workspace

`yield* CI.workspace` returns this run's checkout with its dependencies
installed. The install runs once per run, in a step named `install`, however
many steps ask:

[Build on the installed workspace](../../examples/hitl-deploy/.agents/ci/actions.ts#symbol=build "source")

| Project | Install |
| --- | --- |
| `package-lock.json` or `npm-shrinkwrap.json` | `npm ci` |
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
| `yarn.lock` | `yarn install --immutable` |
| `bun.lock` or `bun.lockb` | `bun install --frozen-lockfile` |
| `package.json` without a lockfile | `<manager> install` |
| No `package.json` | none |

Run again on your machine, `npm ci` is skipped while all it read (the lockfile, `package.json`,
`.npmrc`, Node.js, npm) and everything in `node_modules` is as it left it. The other managers always
run: they see by themselves that nothing changed.
A variable that only an install script reads doesn't make `npm ci` run again: name it with `CI.env`,
or use `CI.always`.

The manager comes from `packageManager` in `package.json`, then
`devEngines.packageManager.name`, then the lockfile, else npm. For another
install, such as one in a subdirectory, check out with `CI.Source` and run it
yourself with `workspace.exec(…)`.

## changed

`workspace.changed(patterns)` compares deployable bytes with the host-selected
successful deployment baseline. It returns `true` when that comparison is
unavailable. Source changes and built-output changes answer different questions.

[Compare built output](../../examples/deploy-changed-output/.agents/ci.ts#symbol=default "source")

## checkpoint

`workspace.checkpoint(name)` captures a revision before temporary work. It returns
a `WorkspaceCheckpoint`. A checkpoint always saves the workspace, once, even on a
runner that otherwise snapshots nothing (Cloudflare's default `when-needed`).
Without a runner (a developer machine, or a workflow inside one host Container),
it copies the workspace's directory. A runner that cannot save its workspaces
fails the checkpoint instead of returning one that restores nothing.

[Save, edit, and restore](../../examples/workspace/.agents/ci/actions.ts#symbol=restore "source")

## directory

`workspace.directory(path)` returns a workspace rooted at a relative subdirectory.
It keeps the workspace identity and revision. Absolute paths and `..` are rejected.
Use it to run project-relative commands in a monorepo.

[Select a directory](../../examples/workspace/.agents/ci/actions.ts#symbol=checkout "source")

## exec

`workspace.exec(command)` runs a shell command through the runner and returns a
workspace. A nonzero exit fails the action with command diagnostics. A missing
execution result is an unknown outcome, not proof the command did not run.

[Run a command](../../examples/local-container/.agents/ci/actions.ts#symbol=verifyContainer "source")

[Local container](../../examples/local-container)

## exists

`workspace.exists(path)` checks for a relative file through the runner. Use it for
optional project configuration or to report a useful error before reading a
required input. It returns a boolean; provider errors can still fail the action.

[Check and read a required file](../../examples/workspace/.agents/ci/actions.ts#symbol=inspect "source")

## readFile

`workspace.readFile(path)` returns text or `undefined` when the file is missing.
It works through the runner's filesystem capability, so hosted code does not
need a host-local path. Absolute paths and `..` are rejected.

[Read project input](../../examples/workspace/.agents/ci/actions.ts#symbol=inspect "source")

## readJson

`workspace.readJson(path, schema)` reads a JSON file and decodes it. A missing
file or a wrong shape fails the step and names the file. A plan doesn't run the
command that writes the file, so give it a value with `CI.whenPlanning`:

[Read what a command wrote](../../examples/npm-publish/.agents/ci.ts#symbol=approve "source {3-5}")

## restore

`checkpoint.restore()` returns the saved workspace revision. It does not undo
network requests, deployments, or other external side effects. Restoration fails
if the runner cannot access the saved revision. Without a runner, it returns a new
copy of the saved directory; the workspace you edited keeps its edits.

[Checkpoint example](../../examples/workspace) · [Snapshot runner](../local-container)

## Command errors

A command that exits non-zero fails `workspace.exec` with `CommandError`, which
carries the exit code and bounded output. When a runner loses the process result
instead, the error says the outcome is unknown: reconcile, do not retry blindly.

[Command errors](./src/index.ts#symbol=CommandError "source")

## Command environment

Remote runners point package managers at `.effect-ci/cache` on every command, so
a plain `npm ci` or `pnpm install` reuses downloads between runs. Local commands
keep your own caches.

Every command sees `CI=true`, on a host and on your machine, as on any CI. Test runners, package managers
and projects' own configs ask for it.
