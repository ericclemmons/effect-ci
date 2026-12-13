# Limit how long a build runs and how often it retries

Retry a build without repeating its installation dependency.

The snippets on this page come from this example's files, which CI runs end to
end.

## Add a retry policy

In `.agents/ci/actions.ts`, import the SDK and Effect:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1-L2 "source")

Pass `retries` as the action's options. This
action fails on its first two attempts, then succeeds. `limit: 2` allows three
attempts:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=flaky "source {9}")

`CI.Attempt` gives the current attempt number.

## Add a timeout

Pass `timeout` the same way. The timeout applies to each attempt:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=slow "source {3}")

## Retry only the body

Resolve prerequisites first, then return the body the runner may retry or time
out. Here, checkout is the prerequisite and the returned command is the body:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=hangingCommand "source {2,4}")

The example's test checks that this timeout interrupts the child process:

[`.agents/ci/tests/execution-policy.test.ts`](./.agents/ci/tests/execution-policy.test.ts#L21-L29 "source")

## Define the workflow

Create `.agents/ci.ts`:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```sh
cd examples/execution-policy
effect-ci run
```

Local execution uses Effect's retry/timeout operators. Cloudflare uses native
Workflow checkpoints. Repeated commands can repeat external effects, so choose
idempotent operations or a provider's deduplication mechanism.

See also [Rollback](../rollback-compensation).
