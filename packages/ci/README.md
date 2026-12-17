# Effect CI SDK

> How do actions keep workflows small?

Actions own prerequisites. Workflows select goals and coordinate events,
decisions and recovery. Sequential `yield*` runs in order;
`CI.all([...])` runs actions in parallel.

[CI.action](./ACTION.md) · [CI.Approval](./APPROVAL.md) ·
[CI.Artifact](./ARTIFACT.md) · [CI.check](./CHECK.md) · [CI.image](./IMAGE.md) ·
[CI.Notifier](./NOTIFIER.md) ·
[CI.env and CI.secret](./SECRET.md) ·
[CI.Source](./SOURCE.md) · [CI.Toolchain](./TOOLCHAIN.md) ·
[CI.workflow](./WORKFLOW.md) · [CI.Workspace](./WORKSPACE.md)

[`.agents/ci.ts`](../../examples/workers-deploy/.agents/ci.ts "source")

```console
$ effect-ci run
…
CI execution summary: ci
Environment: development

✓ install
✓ build depends on install
✓ test depends on install
✓ deploy after build, test
```

Shared prerequisites run once: `npm ci` runs once for both `test` and `build`.
Parallelism is explicit; the runtime does not automatically schedule every
ready node. Named exports are CLI targets. Export
goals deliberately; shared setup usually stays private.

## Put dependencies in the action

An action has two phases:

1. Its generator resolves prerequisites and capabilities.
2. Its returned function does the work after those prerequisites succeed.

[`build`](../../examples/workers-deploy/.agents/ci.ts#symbol=build "source")

`build` yields `CI.workspace` in its generator, so `effect-ci run build` checks
out and installs first. `CI.workspace` runs the package manager's locked install
(`npm ci`, `pnpm install --frozen-lockfile`, …) once per run, however many
actions ask. A pure `CI.check` returns `void`; get a workspace from
`CI.workspace` instead.

Putting lint before test only in the default workflow is not enough: a caller can
request `effect-ci run test` directly. The test action must own its required validation.

## Keep the runner out of the program

`CI.workspace` installs with a command, and custom installs are commands too,
such as `workspace.exec("pnpm install --ignore-workspace", { cache: false })`. Remote
runners point npm, pnpm, Yarn and Bun caches at `.effect-ci/cache`, which they
persist.
The experimental [distributed Turbo recipe](../../examples/turbo-distributed)
adds `Toolchain.turbo(workspace).tags(...)` alongside the existing Node and Mise
toolchains. It expands a native graph during execution, not ordinary planning.

- `CI.Source` supplies checkout. It may come from Git, a local directory, R2,
  Artifacts or a stored revision; actions do not choose provider credentials.
- An action returns a `CI.Workspace` by default. Use `CI.action<void>` for an
  intentional non-workspace result, or `CI.check` for a pure assertion.
- Workspace revisions carry dependency lineage. A checkpoint restores one exact
  revision; a cache restores only its owned paths into the current revision.
- Retry and timeout policy belongs to the action. The runner applies it locally
  or lowers it to native Workflow steps.
- [CI.env](./SECRET.md#cienv) passes a host-approved secret to subsequent commands
  in one step. `CI.secret` reads a redacted value in workflow code. `CI.Artifact` transfers a checked
  output when it must cross to another workload.

GitHub YAML supplies its runner and cache. A Cloudflare host supplies native
Workflows, containers and storage. Both adapters discover conventional Vite+, Turbo
and package download cache paths; task tools own input validation and output
restoration. Neither storage policy nor provider credentials belong in portable
`actions.ts`. See [cache policy](../../examples/cache-policy) for overrides.

## Checks, conditions and recovery

A trusted runner may reuse a `CI.check` pass. Missing or invalid evidence means execute;
an ordinary cache hit is not a signed attestation. Builds and deployments do not
become reusable checks just because their prerequisites were verified.

Optional check/result cache outages execute the work normally, including when an
adapter throws. A failed cache write does not fail successful work. Cancellation
still stops the run; required event/attempt persistence is not an optional cache.

`CI.when` records inspectable conditions. Ordinary `if/else` works too:

```ts
const source = yield* CI.Source
if (yield* source.changed(["apps/site/**", "packages/ui/**"])) {
  yield* deploy()
}
```

`source.changes()` exposes the comparison and changed paths. The event adapter
normally supplies the base; local runs use the remote default branch. Unknown
comparisons run work. An explicit `{ base, head }` override remains available.
Paths use Effect Glob syntax, including dotfiles. Brace alternatives: `**/*.{ts,tsx,json}` matches those extensions
at the root or in nested directories. Unknown comparisons return `true`, so a
negated `source.changed(...)` guard never approves an unknown diff.
See [changed-file conditions](../../examples/conditional-deploy#start-with-a-source-query)
for glob support, deployment baselines and the planning boundary. This does not
infer dependencies or authorize attestation reuse. Action-owned rollback runs in
reverse completion order after terminal failure.

After building, compare the actual deployable with the destination's last
successful deployment:

```ts
const workspace = yield* build()
if (yield* workspace.changed("dist/**")) {
  yield* deploy()
}
```

Hosts supply `RunOptions.workspaceChanges`; absent or unavailable providers run
the work. This is a deployment decision, not a reusable execution receipt. The
[directory adapter](./src/directory-deployment.md) supplies a working local
destination with persisted byte comparison and atomic publication. See the
[executable example](../../examples/conditional-deploy#compare-built-output).
Cloudflare hosts can use [snapshot-backed deployment baselines](../cloudflare/src/snapshot-deployment.md)
with independent current-target byte verification.

Event adapters supply `CI.WorkflowEvent` and, when relevant, `CI.Source`. An error
event need not pretend to be a Git push. Hosted execution still requires an enrolled
program; the remote CLI does not upload arbitrary local TypeScript.

## Writing an executor

Return stdout, stderr and the process exit code. The core rejects a nonzero result
before recording reusable evidence or running dependents. Native adapters must
also throw *inside* their checkpoint: a failed command must never be persisted as
a successful native step. Optional actions may recover a command failure; required
actions may not.

[Examples](../../examples/README.md) · [Execution model source](./src/index.ts)

## Subpath exports

Hosts and adapters import lower-level pieces from subpaths. Workflows rarely
need them.

| Import | Exports |
| --- | --- |
| `effect-ci/command-diagnostics` | Command error encoding, also on `CI` |
| `effect-ci/discord` | `Discord.layer`: post each run to a Discord webhook ([CI.Notifier](./NOTIFIER.md)) |
| `effect-ci/directory-deployment` | `directoryDeployment`: local filesystem deployment destination with byte comparison |
| `effect-ci/input-evidence` | `traceRun`, `inputEvidenceCheckCache`: reuse checks by traced inputs |
| `effect-ci/paths` | `pathPatterns`, `pathFilter`, `pathsMatch`, `pathPrefixes` |
| `effect-ci/slack` | `Slack.layer({ channel })`: post each run to a Slack channel ([CI.Notifier](./NOTIFIER.md)) |
| `effect-ci/source-changes` | `SourceComparison`, `SourceChanges`, `makeSourceQueries` |
| `effect-ci/task-cache` | `taskCacheProgram`, `taskCachePaths`: discover task-runner cache paths |
| `effect-ci/vite-plus` | `parseRunPlan`, `cacheLog`: read `vp run` plans |

Hosts and runners import runtime internals from `@effect-ci/ci/internal`; they
are not part of `CI`. [Observers](./OBSERVERS.md) cover its optional run-event
subscribers.

