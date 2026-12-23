# Retry a flaky test automatically

Give a transient failure another chance, with a bounded delay.

The snippets on this page come from this example's files, which CI runs end to
end.

## Add a retry policy to the check

In `.agents/ci/actions.ts`, pass a `retries` option to the check. One retry
means two total attempts, with a constant 1 second delay between them. To
simulate a transient failure, this check reads `CI.Attempt`, fails on attempt 1,
and passes on attempt 2:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source {10}")

Use retries for operations safe to repeat. They do not make external writes
idempotent. See [timeouts and execution policy](../execution-policy).

## Run the check from the workflow

Call the check from `.agents/ci.ts`. The workflow needs nothing
retry-specific:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```console
$ cd examples/retry
$ effect-ci run
[flaky test] ↻ attempt 1 of 2 failed, retrying

✓ passed in 2.2 s                                                          ran 1

  flaky test  1.3 s                          ██████████████████████████████████

ci profile · every call
```
