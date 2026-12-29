# CI.always

Steps are reused by default. When a step's traced inputs are unchanged
since a pass, the step can be reused, and the files it wrote come back:

> [!NOTE]
> This is a prototype: reuse can miss a changed input. Where a wrong reuse would matter,
> run with `--force` or pipe the step through `CI.always`.
>
> The clock and random numbers aren't inputs. A step that uses them can be reused.
> So can the plan of your `ci.ts`, while the files it read are unchanged.

| Step, same traced inputs as an earlier pass on its branch | What happens |
| --- | --- |
| `ci run lint` (wrote nothing) | `⚡ lint  reused: inputs unchanged`: skipped |
| `ci run build` (wrote `dist/`) | `$ node scripts/build.js ⚡ cached`: the Vite+ cache restores `dist/` |
| an approved step | reuses its pass and replays its approval: `⚡ previously approved` |
| `CI.step(…).pipe(CI.always)` | runs |

The host skips a step from its own record of what each pass read, on whichever
branch it ran, and starts no container. A step that only ever ran on main runs again there when you
change something back: it may have shipped something. On your machine, a pass that wrote files runs through Vite+, whose cache
restores what it wrote without running it. Signed Git notes can carry a pass between
machines ([example](../../examples/verification-evidence)). When a traced input
changed, the step runs, and the run prints the first difference. `effect-ci run --force` runs everything.

Only traced commands are reused. One that can't be traced, or runs with
`trace: false`, runs again on every commit.

Pipe a step through `CI.always` to run it every time, such as a smoke test
against production. It opts out of the host's record, signed notes, the Vite+ cache and step replay:

```ts
export const smoke = CI.step("smoke", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("pnpm smoke")
}).pipe(CI.always)
```

A deploy can be reused like any step. Pipe it through `CI.always` when it must run
every time, or when its target isn't a traced input, such as a token or account in
the environment that differs between a branch and main.

## What makes a build run again

A deploy that yields a build first ships the files that build already wrote, on its
branch or in the merge queue. The output says which build, or why it ran:

```
build │ reused from 7b3e19d, built 2 hours ago: inputs unchanged
build │ ran, src/app.ts changed
```

| It runs again when | |
| --- | --- |
| a file it read, its commands or its image changed | |
| it read the commit id, a tag or the history, and there is a new commit | a version in the footer, `git describe` |
| it was given a `CI.secret`, a `CI.env` value or a person's answer | declare what differs between staging and production |
| the deploy did something before it | `cp .env.production .env`, then `yield* build` |
| the deploy gives it something of its own | a service, a layer, or a variable of `ci.ts` that a function changes |
| what it wrote can't be brought along whole | over 64 MB, a link that leads outside the project, files in `node_modules` |
| the build is more than a day old | |

- An undeclared variable is hidden from the build, and the output names it. Add `yield* CI.env("NAME")`.
- The date, random numbers and fetched data aren't seen. Ask for what changed first, as below, or use `CI.always`.
- What the deploy needs from the build belongs in the project folder. Files in your home folder or
  `/tmp` don't come along, and only a deploy that fails says so: after `npm config set tag next` in the build, `npm publish`
  in the deploy tags `latest`. Put it in the project's `.npmrc` or `publishConfig`, or run it in the deploy.

## Content from outside your repository

A build that puts in content from a CMS gives something else when that content
changes, though your files didn't. Ask for its version in a small `CI.always` step,
and let the build yield it first:

[`check for updates`](../../examples/workers-deploy/.agents/ci/content-updates.ts#symbol=contentVersion "source")

[`build`](../../examples/workers-deploy/.agents/ci/content-updates.ts#symbol=build "source {2}")

On the host, every run asks, nightly runs too. The build and the deploy after it
run only when the answer differs from what their last run on that branch got.

| What the step does | On the host |
| --- | --- |
| Returns the answer it got at that step's last run | the steps that yield it first can be reused |
| Returns something else | they run |
| Returns nothing, `null`, `""` or a secret | they run |
| Fails | the run fails, and they don't run |
| Asks with a command (`workspace.exec("curl …")`) | they run every time: that answer isn't compared |

- Return what changed, such as a date or an id. A step that returns `"ok"` says that nothing did.
- Keep `CI.always` on it. Without it, the host reuses this step too, and never asks again.
- `ci run` on your machine asks each time too, and runs the build again when the answer changed.

[Reusable lint](../../examples/verification-evidence/.agents/ci/actions.ts#symbol=lint "source")

[Reuse](../../examples/verification-evidence)
