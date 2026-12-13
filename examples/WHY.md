# Why Effect CI

If a test fails after lint passes, which jobs should run again? In Effect CI
the code that passes a result from one action to another also answers that
question.

## Compose checks in TypeScript

In this [rerun example](./dependency-aware-reruns), `build` asks `test` for a
workspace. TypeScript knows the result has an `exec` method. The example uses
`echo` so you can see the order without installing or compiling anything.

[Build after tests](./dependency-aware-reruns/.agents/ci/actions.ts#symbol=build "source")

Lint and formatting need the install but don't need the test result. Run all
three branches together and make only formatting optional:

[Run independent branches](./dependency-aware-reruns/.agents/ci.ts "source")

## Let the calls set the order

Effect CI records **demand order**: sequential calls wait for the preceding
call. Concurrent branches can start independently. In this [split test
suite](./test-splitting), report verification waits for both shards:

[Wait for all shards](./test-splitting/.agents/ci.ts "source")

Within one run, asking for the same action again reuses its result. That's
how the verifier can collect typed reports without running the shards twice.

[Verify the reports](./test-splitting/.agents/ci/actions.ts#symbol=verifyReports "source")

## Rerun only what depends on the failure

Back in the first workflow, the action you choose determines the work:

| Rerun | Run again | Reuse |
| --- | --- | --- |
| `format` | format | checkout, install, lint, test, build |
| `test` | test → build | checkout, install, lint, format |
| `install` | install, lint, format, test → build | checkout |

Across pushes, a [download cache](./package-manager-cache) saves network work
but still runs the install. [Input tracking](./traced-cache) can skip a command
when the files it read are unchanged. An [unrelated push](./supersede-by-inputs)
can also leave an in-flight check running.

## Measure the difference

In the [fan-out benchmark](./fanout-reuse-bench), ten agents landed changes by
squash merge. With one check per package, matching commit IDs skipped **0%**
of checks on main. Matching inputs skipped **79%**. The benchmark counts real
skips but assigns a fixed cost per check. For measured elapsed times, compare
the [paired runs](../apps/docs/ABOUT.md#run-replay).

To run the checks on Cloudflare Containers and report the results in GitHub,
see [GitHub checks on Cloudflare](./github-cloudflare-ci).
