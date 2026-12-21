# CI.check

Every step is cached, signed and reused by default. When a step's traced inputs
are unchanged since a pass, the step is not run again, and the files it wrote
come back:

| Step on main, same inputs as a branch pass | What happens |
| --- | --- |
| `ci run lint` (wrote nothing) | `◆ lint … verified by the receipt for host-run:…`: skipped |
| `ci run build` (wrote `dist/`) | `$ node scripts/build.js ⚡ cached`: the Vite+ cache restores `dist/` |
| an approved step | reuses its pass and replays its approval: `⚡ previously approved` |
| `CI.step(…).pipe(CI.always)` | runs |

A pass that wrote nothing is skipped on its host receipt (or signed Git notes).
A pass that wrote files runs through Vite+, whose cache restores what it wrote
without running it. Any changed input runs the step, and the run prints the
first difference. `effect-ci run --force` runs everything.

Only traced commands are reused: a package.json script run through Vite+ with
`workspace.exec("pnpm build")`. A command Vite+ doesn't trace always runs.

## CI.always

The one opt-out. A step that must run every time, such as a smoke test against
production, opts out of receipts, the Vite+ cache and step replay:

```ts
export const smoke = CI.step("smoke", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("pnpm smoke")
}).pipe(CI.always)
```

A deploy reuses like any step: with the same inputs, it already deployed them.
When its target is not one of its traced inputs, such as a token or account in
the environment that differs between a branch and main, pipe it through
`CI.always`.

## CI.check (deprecated)

`CI.step("lint", body).pipe(CI.check)` is now the same as `CI.step<void>("lint", body)`:
a step that returns no workspace, so a runner never snapshots it. A check cache
without `reusesSteps`, such as commit-keyed notes, is still asked only about
`CI.check` steps.

[Inspect required files](../../examples/workspace/.agents/ci/actions.ts#symbol=inspect "source")
[Reusable check](../../examples/verification-evidence/.agents/ci/actions.ts#symbol=lint "source")
[Reuse](../../examples/verification-evidence)
