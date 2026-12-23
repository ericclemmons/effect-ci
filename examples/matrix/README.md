# Test every combination of locale and currency

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

> How do I check every combination of two independent configuration axes?

```mermaid
flowchart LR
  step_checkout["checkout"]
  step_test_de_DE_EUR["test de-DE EUR"]
  step_test_de_DE_USD["test de-DE USD"]
  step_test_en_US_EUR["test en-US EUR"]
  step_test_en_US_USD["test en-US USD"]
  step_checkout --> step_test_de_DE_EUR
  step_checkout --> step_test_de_DE_USD
  step_checkout --> step_test_en_US_EUR
  step_checkout --> step_test_en_US_USD
```

---

This recipe runs the same currency-formatting check for **two locales × two
currencies**, producing four parallel actions. Every combination runs; this is
coverage expansion, not test splitting. The small fixture needs only Node 24+.
Node versions, browsers or operating systems can also be matrix axes, but require
a runner that supplies those environments; this recipe does not simulate them.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the matrix actions

Create `.agents/ci/actions.ts`. Check out the source once. The checks in this
example live in `app/`:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source")

Then create one action definition per combination. Action IDs include both
dimensions because Effect CI memoizes by action ID, not by arguments:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checks "source {3}")

Each action runs this example's `app/verify.mjs` with its locale and currency.
Replace that command with your own check.

## Run the combinations in parallel

Create `.agents/ci.ts`. Each combination is independent, so they
all run at once:

[`.agents/ci.ts`](./.agents/ci.ts "source {4}")

## Run it

From the repository root after `pnpm install`:

```sh
cd examples/matrix
effect-ci plan
effect-ci run --format=text
node --test .agents/ci/tests/matrix.test.ts
```

Expected result: four passing combinations and one shared checkout.
To demonstrate failure, prefix the run command with
`FAIL_COMBINATION="en-US USD"`; that combination fails and the workflow exits nonzero.

## Compare with GitHub Actions

Plain GitHub Actions uses `strategy.matrix` with the same two axes and
`fail-fast: false`:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L11-L29 "source {4-8}")

Compare it with the [Effect-on-GitHub caller](./.github/workflows/effect-on-github.yml).
The repository's [parallel recipe checks](../../.github/workflows/parallel-recipes.yml)
exercise native matrix jobs, shard report aggregation, and reuse of measured
timing history.

See the [recorded execution evidence](../parallel-recipes-verification.md) for the
local, native GitHub, and Effect-on-GitHub runs. Hosted Cloudflare runs are
included in that evidence.

## Run on Cloudflare

This recipe owns its Worker and deployment configuration. The Worker wraps the
same workflow in a Cloudflare Workflow entrypoint:

[`src/worker.ts`](./src/worker.ts "source {7-11}")

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

From this recipe's directory, with Docker running and `cf` signed in:

```sh
pnpm exec cf deploy
pnpm exec cf workflows instances create effect-ci-matrix --instance-id matrix-1 --params '{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"COMMIT_SHA"}'
pnpm exec cf workflows instances get matrix-1 --workflow-name effect-ci-matrix
```

Use a pushed, full commit SHA. The hosted runner checks out that immutable source;
it does not execute uncommitted local files. Each parallel action gets its own Container.
