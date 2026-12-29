# Trusted runner receipts

Local execution is feedback. Remote execution and SCM CI share the host's check
definitions, runner and receipt authority. Neither trusts a developer's “passed” flag.

A successful pure command produces an Ed25519 receipt binding:

- repository and exact commit;
- workflow, check and command;
- host policy, prepared inputs and runtime;
- originating run, completion time and stdout/stderr digests.

The signature attests to execution. It does not sign Git history, approve a PR,
authorize a deployment or prove that a model's review is correct.

## Execution

`runnerCheckCache` identifies prepared inputs before execution. A valid receipt
for those inputs skips only that pure command. Otherwise the ordinary runner
executes it. Exit code zero and an unchanged post-execution identity permit a
host-only `record` call. Failure, missing identity or a changed input cannot mint
evidence. Storage/signing failure leaves a miss for the next run.

`CheckCache.record(request, result)` receives the actual executor result. Ordinary
actions never enter this path. The identifying callback is part of the trusted
runner: hashing a lockfile supplied by the project is not sufficient.

## Boundaries

Exact-commit reuse only. Squash/rebase/integration commits require new evidence.
Deployments and approvals are never cached successes.

## Durable step results

`StepResultCache` is a host adapter at the completed-step boundary. Lookup happens
before the step's body runs, so an eligible hit can return the saved result
without recreating its prerequisites. Record happens after successful execution
and workspace commit. Planning never reads/writes this store. Provider failures
miss; failed execution or commit cannot record a success. Rollback-bearing actions
keep their normal lifecycle rather than entering this cache.

A later run verifies the receipt, checks snapshot availability, and hydrates a
Workspace with the receiving run's owner—not the producer's workspace ID. The
publisher reads the saved build files through that workspace. No separate
publish/upload/restore calls are added to the user's workflow.

An unavailable snapshot is a durable miss without provider-read retries. A
successful rebuild records a new result while retaining prior run receipts.
Replaying an older producing run cannot move the latest pointer backwards.

The kernel result contract also permits other return values, such as R2-backed
recording handles. Storage backing belongs to
the provider, not a new user-facing workflow concept.

The current remote source is a pushed Git commit, not an unpublished checkout.
Receipt storage is a repository-scoped private authority, not yet a general
commit dossier or landing queue.
