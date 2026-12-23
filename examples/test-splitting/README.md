# Run one test suite across several jobs

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

> How do I split one test suite across jobs without running any test twice?

```mermaid
flowchart LR
  step_checkout["checkout"]
  step_test_shard_0_2["test shard 0/2"]
  step_test_shard_1_2["test shard 1/2"]
  step_verify_shard_reports["verify shard reports"]
  step_checkout --> step_test_shard_0_2
  step_checkout --> step_test_shard_1_2
  step_checkout --> step_verify_shard_reports
  step_test_shard_0_2 --> step_verify_shard_reports
  step_test_shard_1_2 --> step_verify_shard_reports
```

---

This recipe discovers six test files, sorts their paths, and assigns file `i`
to shard `i % 2`. Each shard receives three files. Their union is the complete
suite and their intersection is empty. No historical timings are required.

The [matrix recipe](../matrix) expands configuration coverage; this recipe
partitions one suite. [Timing-aware splitting](../timing-aware-splitting) adds
duration-based assignment without changing what counts as a candidate.

The snippets on this page come from this example's files, which CI runs end to
end.

## Add a splitter

The splitter is plain JavaScript. It sorts the candidates and deals them out
round-robin:

[`app/scripts/split.mjs`](./app/scripts/split.mjs "source {6}")

## Run one shard

Add a script that discovers the test files, runs only the files for one shard,
and writes a JSON report under `app/reports/`. An empty shard runs nothing. A
failing test sets a nonzero exit code, so its shard, and therefore the workflow,
fails.

[`app/scripts/run-shard.mjs`](./app/scripts/run-shard.mjs "source {12}")

## Check that every test ran once

Add a script that compares the shard reports with the full candidate list:

[`app/scripts/verify-reports.mjs`](./app/scripts/verify-reports.mjs "source {15}")

## Define the actions

Create `.agents/ci/actions.ts`. Start with the imports and a checkout action:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1-L2 "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Each shard returns its report as its result:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=ShardReport "source")

Create one action per shard. Each needs its own action ID: calling one memoized
action with different arguments would not create separate shards.

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=shards "source {2}")

The final action waits for every shard, then passes their reports to the check
script as one shell-quoted argument:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=shellQuote "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verifyReports "source")

## Define the workflow

Create `.agents/ci.ts`. The shards are independent, so they run at
once; the verifier yields every shard, so it runs after them:

[`.agents/ci.ts`](./.agents/ci.ts "source {5}")

## Run it

The fixture includes deliberate unequal delays. Equal file counts do not imply
equal work.

From the repository root after `pnpm install`:

```sh
cd examples/test-splitting
effect-ci plan
effect-ci run --format=text
node --test .agents/ci/tests/test-splitting.test.ts
```

Expected result: `a,c,e` on shard 0 and `b,d,f` on shard 1, six passes in total.
Prefix the run command with `FAIL_TEST=a` to demonstrate a failed shard.

## Compare with GitHub Actions

The plain GitHub Actions workflow uses a two-entry shard matrix and the same
standalone script. Reports upload even on test failure.

[Plain GitHub Actions](./.github/workflows/github.yml#L12-L33 "source")

Compare it with the [Effect-on-GitHub caller](./.github/workflows/effect-on-github.yml).
The repository’s [parallel recipe checks](../../.github/workflows/parallel-recipes.yml)
exercise native matrix jobs, shard report aggregation, and reuse of measured
timing history.

See the [recorded execution evidence](../parallel-recipes-verification.md) for the
local, native GitHub, and Effect-on-GitHub runs. Hosted Cloudflare runs are
included in that evidence.

## Run on Cloudflare

This recipe owns its Worker and its [deployment configuration](./cloudflare.config.ts):

[Worker](./src/worker.ts "source")

From this recipe's directory, with Docker running and `cf` signed in:

```sh
pnpm exec cf deploy
pnpm exec cf workflows instances create effect-ci-test-splitting --instance-id test-splitting-1 --params '{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"COMMIT_SHA"}'
pnpm exec cf workflows instances get test-splitting-1 --workflow-name effect-ci-test-splitting
```

Use a pushed, full commit SHA. The hosted runner checks out that immutable source;
it does not execute uncommitted local files. Each parallel action gets its own Container.
