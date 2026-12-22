# Deploy only on pushes to main

Use the event and branch to decide when to deploy. You can also skip work
when its inputs did not change.

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with a source query

Create `.agents/ci/actions.ts` with the deploy action. It checks out the
source and runs the deploy command:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source")

Create a workflow that asks `CI.Source` whether the deployment's inputs changed,
then deploys only in that branch:

[`.agents/ci/if-else.ts`](./.agents/ci/if-else.ts "source {7-16}")

Paths are repository-relative. Include shared dependencies and configuration.
Effect globs include dotfiles and support `*`, `**`, `?`, character classes, and brace alternatives such as `**/*.{ts,tsx,json}`.
Added, deleted, and renamed paths count. Unknown comparisons return `true`.

```sh
cd examples/conditional-deploy
effect-ci run .agents/ci/if-else.ts
```

This deployment prints a message. Local comparisons use the remote default
branch; event adapters supply the comparison in CI.

## Compare built output

A source change need not change what ships. Build first, then compare the result.

Start with the host configuration: one local destination and its complete
deployable scope. A remote host supplies its own provider:

[`.agents/ci/output-changes.ts`](./.agents/ci/output-changes.ts#L1-L10 "source")

Build, then publish the built workspace to that destination:

[`.agents/ci/output-changes.ts`](./.agents/ci/output-changes.ts#L12-L23 "source")

Pass the destination's change comparison to the local run, then deploy only when
`dist/**` changed:

[`.agents/ci/output-changes.ts`](./.agents/ci/output-changes.ts#symbol=local "source")

[`.agents/ci/output-changes.ts`](./.agents/ci/output-changes.ts#symbol=default "source {4}")

```sh
effect-ci run .agents/ci/output-changes.ts
effect-ci run .agents/ci/output-changes.ts
```

The first run publishes a local directory; the second skips it. Edit
[the shared module](./outputs/shared/message.mjs) and repeat: changed output
publishes again. Failed publication keeps the previous successful baseline.

## Condition on the event and branch

Read the event the `Push` handler receives and branch with plain JavaScript:

[`.agents/ci/if-event.ts`](./.agents/ci/if-event.ts "source")

`event.branch` is the short name (`main`); `event.ref` is the full
`refs/heads/main`. A merge-queue check has its own handler, which only tests: the
commit has not landed yet.

A plan follows the event it is given, like a run. Preview the run on main:

```sh
EFFECT_CI_EVENT=push GITHUB_REF=refs/heads/main effect-ci --workflow .agents/ci/if-event.ts plan --format=text
```

```text
CI plan: conditional-deploy
○ checkout
○ test
  $ echo test
○ deploy depends on checkout after test
  $ echo deploy
```

Ask before deploying with an approval and a command in the same branch. The
command waits for the answer:

[`.agents/ci/if-approval.ts`](./.agents/ci/if-approval.ts "source")

```text
⏸ Ship it? after build, lint
○ echo deploy if approved
  $ echo deploy
```

To print the condition in every plan, whatever the event, use `CI.when`. It
also marks the step skipped in the run summary:

[`.agents/ci.ts`](./.agents/ci.ts#L5-L12 "source")
