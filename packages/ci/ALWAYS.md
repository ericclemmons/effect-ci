# CI.always

Steps are cached and signed by default. When a step's traced inputs are unchanged
since a pass, the step can be reused, and the files it wrote come back:

> [!NOTE]
> This is a prototype: reuse can miss a changed input. Where a wrong reuse would matter,
> run with `--force` or pipe the step through `CI.always`.
>
> The clock and random numbers aren't inputs. A step that uses them can be reused.
> So can the plan of your `ci.ts`, while the files it read are unchanged.

| Step, same traced inputs as an earlier pass on its branch | What happens |
| --- | --- |
| `ci run lint` (wrote nothing) | `◆ lint … verified by the receipt for host-run:…`: skipped |
| `ci run build` (wrote `dist/`) | `$ node scripts/build.js ⚡ cached`: the Vite+ cache restores `dist/` |
| an approved step | reuses its pass and replays its approval: `⚡ previously approved` |
| `CI.step(…).pipe(CI.always)` | runs |

A pass that wrote nothing is skipped on its host receipt (or signed Git notes).
A pass that wrote files runs through Vite+, whose cache restores what it wrote
without running it. When a traced input changed, the step runs, and the run
prints the first difference. `effect-ci run --force` runs everything.

Only traced commands are reused: a package.json script run through Vite+ with
`workspace.exec("pnpm build")`. A command Vite+ doesn't trace always runs.

Pipe a step through `CI.always` to run it every time, such as a smoke test
against production. It opts out of receipts, the Vite+ cache and step replay:

```ts
export const smoke = CI.step("smoke", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("pnpm smoke")
}).pipe(CI.always)
```

A deploy can be reused like any step. Pipe it through `CI.always` when it must run
every time, or when its target isn't a traced input, such as a token or account in
the environment that differs between a branch and main.

[Reusable lint](../../examples/verification-evidence/.agents/ci/actions.ts#symbol=lint "source")

[Reuse](../../examples/verification-evidence)
