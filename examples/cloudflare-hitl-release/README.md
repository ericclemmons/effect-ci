# Approve or reject a release in Slack

Build on Cloudflare, ask a reviewer in Slack, and release only after approval.

```text
checkout → install → build → wait for approval → release
```

The release action requests `CI.Approval`. Cloudflare suspends the Workflow
until the authorized reviewer selects Approve or Reject on the Slack card.
No container needs to stay alive while waiting.

The snippets on this page come from this example's files, which CI runs end to
end.

## Ask for approval in the release action

In `.agents/ci/actions.ts`, the release action builds first, then requests
approval before it runs the release command:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=release "source {3-8}")

A step whose inputs are unchanged is normally reused, not run. `CI.always` makes every
approval release, for example the same build again after a rollback.

The action does not know whether the question goes to Slack or the terminal.
The host decides. This example prints the release command instead of deploying a
production service.

The checkout, install, and build actions it depends on are ordinary:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1-L19 "source")

## Define the workflow

Create `.agents/ci.ts`. Branches build; only `main`
asks and releases:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it on Cloudflare

Export the Worker and the Workflow entrypoint from `src/worker.ts`:

[`src/worker.ts`](./src/worker.ts "source")

Declare the workspace container and the Workflow in `cloudflare.config.ts`:

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

For Slack, follow the [notification and approval setup](../../apps/effect-ci/README.md#discord--slack-notifications-and-hitl).
Credentials and the reviewer list stay with the host.

## Try it locally

```sh
cd examples/cloudflare-hitl-release
effect-ci run
```

On `main`, local execution asks in the terminal. Release prints a message rather than
deploying a production service.
