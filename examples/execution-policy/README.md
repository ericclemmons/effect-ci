# Limit how long a build runs and how often it retries

Retry a build without repeating its installation dependency.

The snippets on this page come from this example's files, which CI runs end to
end.

## Add a retry policy

In `.agents/ci/actions.ts`, import the SDK and Effect:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1-L2 "source")

Pipe the step through `CI.retry`. It takes the same options as `Effect.retry`.
This step fails on its first two attempts, then succeeds. `times: 2` allows
three attempts:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=flaky "source {8}")

`CI.Attempt` gives the current attempt number.

## Add a timeout

Pipe it through `CI.timeout`. Before `CI.retry` it times each attempt; after, all
of them together:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=slow "source {2}")

## Retry only the body

A step runs once, so a retry repeats the body and not the steps it yields. Here
the timeout covers the command and the wait for the checkout:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=hangingCommand "source {2,5}")

The example's test checks that this timeout interrupts the child process:

[`.agents/ci/tests/execution-policy.test.ts`](./.agents/ci/tests/execution-policy.test.ts#L19-L27 "source")

## Define the workflow

Create `.agents/ci.ts`:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```sh
cd examples/execution-policy
effect-ci run
```

Retries and timeouts are Effect's own, on your laptop and on a host.
Repeated commands can repeat external effects, so choose
idempotent operations or a provider's deduplication mechanism.

See also [Rollback](../rollback-compensation).
