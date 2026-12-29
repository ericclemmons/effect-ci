# Resume a Cloudflare build from a saved step

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare` is not on npm.

Run checkout, install, and build as durable actions without handling snapshot IDs.

The Cloudflare runner checkpoints each action's workspace and restores it after
suspension or container eviction. This example disables live reuse so every
consumer restores its prerequisite's saved revision.

The snippets on this page come from this example's files, which CI runs end to
end.

## Return the workspace from each action

Create `.agents/ci/actions.ts`. Each action returns its updated workspace.
That return value is what the runner saves:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source")

Create `.agents/ci.ts`. It builds on pushes, pull requests, merge-queue checks
and manual runs:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Add the Worker adapter

Export the workflow as a Cloudflare Workflow entrypoint in `src/worker.ts`.
`reuseWorkspace: false` makes every action restore from its prerequisite's
checkpoint instead of reusing a live container:

[`src/worker.ts`](./src/worker.ts#symbol=EffectCIWorkflow "source {3}")

## Try it

Run the portable workflow locally:

```sh
cd examples/cloudflare-runner
effect-ci run
```

For native execution, deploy [`cloudflare.config.ts`](./cloudflare.config.ts) with `cf deploy`.
