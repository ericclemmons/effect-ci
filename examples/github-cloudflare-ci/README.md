# Run GitHub checks on Cloudflare

> [!NOTE]
> Runs inside this repository only: `@effect-ci/github-cloudflare` is not on npm.

Keep source and checks on GitHub while Cloudflare runs checkout, install, and build.

The signed GitHub event selects a commit. A native Cloudflare Workflow executes
the portable actions below and reports progress to GitHub.

The snippets on this page come from this example's files, which CI runs end to
end.

## Define the actions

Create `.agents/ci/actions.ts`. Start with the SDK import:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1 "source")

Check out the commit. This example's application lives in `app/`, so checkout
returns that directory as the workspace:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=checkout "source 'workspace.directory(\"app\")'")

Install dependencies, then build. Each action calls the one before it, so they
run in order:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=install "source")

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=build "source")

## Define the workflow

Create `.agents/ci.ts`. It returns the build, which runs checkout
and install first:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it locally

```sh
cd examples/github-cloudflare-ci
effect-ci run
```

## Run it on Cloudflare

For hosted execution, configure the GitHub App and service using the
[host guide](../../apps/effect-ci/README.md). Remote dispatch runs that service's
configured program against a pushed commit; it does not upload local edits.

To pause for a human before release, see
[Post each run to Slack and Discord](../notifications).
