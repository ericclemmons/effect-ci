# Reuse downloaded packages across runs

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Avoid downloading packages again without skipping installation.

The capability uses `.effect-ci/cache/npm`. The runner persists that directory;
npm still runs the locked install against the current checkout.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the source. The project lives in `app/`, so the action returns that
directory as the workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source 'workspace.directory(\"app\")'")

Install with `npm ci`, pointing `npm_config_cache` at `.effect-ci/cache/npm`
so the download cache lives where the runner persists it. The optional `offline` setting adds `--offline`, which fails the install
if a package is not already cached:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source 'npm_config_cache'")

Run the project's script on the installed workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=verify "source")

## Define the workflow

Create `.agents/ci.ts`. It passes an optional `offline` parameter
from the event payload to the install:

[`.agents/ci.ts`](./.agents/ci.ts "source {12-14}")

## Persist the cache directory

The hosted runner keeps the directory between runs. Configure it in
`src/worker.ts`. `keyFiles` ties the cache to the lockfile, and `paths` names the
directory the install writes:

[`src/worker.ts`](./src/worker.ts "source {15-19}")

## Run it

```sh
cd examples/package-manager-cache
effect-ci run
effect-ci run
```

The second run can reuse downloads. This caches package bytes, not the result
of a test or build. See [Task caching](../vite-plus-cache) to skip unchanged
work.

## Compare with GitHub Actions

`actions/setup-node` caches npm downloads keyed on the lockfile:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L11-L25 "source {9-12}")
