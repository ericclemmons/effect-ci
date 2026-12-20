# CI.check

Pipe a step through `CI.check` for an assertion that returns no workspace or
domain result: `CI.step("lint", body).pipe(CI.check)`. It succeeds or fails.
Dependencies belong in the body, just as they do in any step.

Its body may end with `workspace.exec(...)`. The check discards that
workspace, so a runner never commits or snapshots it after the command passes.
A long hosted test step then has no post-command snapshot that can fail when its
container is replaced.

[Inspect required files](../../examples/workspace/.agents/ci/actions.ts#symbol=inspect "source")

A check has no side effects, so a trusted runner may reuse its pass instead of
running it again. The runner's check cache decides which evidence it trusts: a
signed pass for the same commit, or for the same traced inputs on any commit.
Missing or invalid evidence runs the check normally.

[Reusable check](../../examples/verification-evidence/.agents/ci/actions.ts#symbol=lint "source")

Use a plain step for builds and deployments. Use [CI.optional](./WORKFLOW.md#optional)
when a failed assertion may be reported as a warning.

## Every step is reusable by default

You rarely need `CI.check`. Every step is reusable unless it has a side effect:

| Step | Reused when the inputs match |
| --- | --- |
| `ci run lint` (zero-config package.json script) | any pass: each script is a check |
| `CI.step("lint", …)` | a pass that wrote no files |
| `CI.step("build", …)` writing `dist/` | never: a later step reads `dist/` (Vite+ still replays it) |
| `CI.step("lint", …).pipe(CI.check)` | any pass, even one that wrote files |
| `deploy`, `release:npm`, `"ci": "wrangler deploy"` | never |
| `CI.step(…).pipe(CI.sideEffect)` | never |

A step always runs when any of these is true:

- Its name has a side-effect word: deploy, release, publish, ship, push, upload,
  promote, rollback, migrate, seed, provision, apply, destroy, teardown, tag,
  version, changeset, notify, sync, install, prepare. npm hooks count too, such
  as `prepublishOnly` or `postversion`.
- A zero-config script's command deploys, publishes, releases, pushes, uploads,
  promotes, rolls back or migrates (`"ci": "wrangler deploy"`).
- It has a `CI.rollback`.
- It is piped through `CI.sideEffect`:

```ts
export const warm = CI.step("warm cache", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("pnpm warm") // writes to a remote cache
}).pipe(CI.sideEffect)
```

An approval, a `CI.secret`, a `concurrency` group or a published `CI.Artifact`
does not stop reuse, just as it does not stop step replay: an approved step with
the same inputs reuses its pass and its approval. A step that writes the files it
publishes wrote files, so it runs.

A step is reused only through a host receipt or signed evidence for a traced
command (a package.json script run through Vite+). `effect-ci run --force` runs
everything.

The word lists are `CI.sideEffectWords` and `CI.sideEffectCommandWords`.
`CI.looksLikeSideEffect("release:npm")` applies them to a name and an optional
command, and `CI.reusableBy` gives a step's rule: `"check"`, `"step"` or
`undefined` (always runs).

[Reuse](../../examples/verification-evidence)
