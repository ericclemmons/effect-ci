# Laboratory reference

Internal wiring for this repository, not setup for a new app.

## This repository's CI and CD

The root [workflow](../../.agents/ci.ts) runs monorepo checks, platform
tests, SDK build, and the tutorial's normal test/build. GitHub Actions runs the
shared validation entrypoint on PRs and `main`. Recipe checks remain enabled
for demo-only edits.

```sh
pnpm install
export PATH="$PWD/node_modules/.bin:$PATH"
effect-ci plan
effect-ci run
```

The signed GitHub App event selects the root workflow for native Cloudflare
execution. The host imports that workflow directly, like the other examples.
After validation, a push to `main` builds each product app and runs:

```sh
cf workers triggers deploy --prebuilt
cf deploy --prebuilt
```

That's ordinary CD, including the declared infrastructure—not a separate
code-only publisher, HMD gate, version-management protocol or manual deploy goal.
A failed check prevents deployment. A failed trigger/deploy command stops later
apps. The runner must have Cloudflare deployment credentials and a working
Docker daemon for app image builds; an App installation is not a Cloudflare
deployment credential. Supporting GitHub validation jobs do not receive those
credentials. Nothing here arms an AI flow or uploads a new secret.

The native host's CI image includes Node, pnpm and Docker. Its configured
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are supplied to the main
deployment commands as per-process environment values, not command arguments or
workspace files. Check/build/fixture commands do not receive them. The local
workflow uses your existing CLI login.

`examples/walkthrough` is a human tutorial/template, not a monorepo deployment target.
Its copied repository owns its own `main` and eventual release policy. Verification fixtures are never deployed
automatically either.

## Repository layout

- `apps/effect-ci`: the native CI host.
- `apps/github-actions-runner`: optional GitHub OIDC credentials and Actions execution.
- `examples/walkthrough`: the standalone, copy-out human tutorial; tested, not deployed.
- `test/apps`: deployable test hosts (HMD, notification and
  hosted-example fixtures). They are not required product installations or CD targets.
- `test/fixtures/demo`: the walkthrough app as a fixture, and its original evidence.
- `packages`: reusable runtime, CLI and provider packages.

## Execution model

Actions own prerequisites. Workflows request goals:

[Repository workflow](../../.agents/ci.ts#symbol=default "source")

- Shared prerequisites run once. Parallelism is explicit.
- Source and runner adapters change where work runs, not the action definitions.
- Caching reuses task output. Attestation verifies exact committed inputs; they
  are different capabilities.
- Failed commands retain bounded stdout/stderr. A nonzero exit code is failure,
  including when a custom executor returns it instead of throwing.
- Remote runs select an enrolled hosted program; they do not upload local code.

Host SDK: [record actual attempts](../../packages/cloudflare/src/host-attempt.md),
and [sign check/action results](../../packages/cloudflare/src/execution-receipt.md).
These hooks do not automatically enroll a signer or prove that outputs remain
available. Reuse and PR approval stay in host/workflow policy.

[SDK and adapter contracts](../../packages/ci/README.md) ·
[Hosted setup](../effect-ci/README.md) ·
[Examples](../../examples/README.md)

## Deployable apps

[`apps/github-actions-runner`](../github-actions-runner/README.md) is an optional
GitHub Actions runner on Cloudflare Containers: change `runs-on`, keep native YAML
steps and logs. It is separate from Effect CI's native Workflow runner and needs its own GitHub App. Its private-fixture
[live proof](../github-actions-runner/README.md#verification) includes
checkout, Node/pnpm setup, install, build, native logs and ephemeral cleanup.

[`apps/effect-ci`](../effect-ci/README.md) is the self-hosted Cloudflare
service: `ci setup` deploys it behind Cloudflare Access.

[`test/apps/example-runner`](../../test/apps/example-runner) hosts unchanged consumer workflows
for real Cloudflare coverage checks, separately from the host.

Workflows and exported actions serve different entrypoints:

- A workflow routes normalized external events. `CI.when` keeps event/ref predicates
  inspectable in the plan; ordinary Effect matching can route runtime-only payloads.
  A push, deleted branch, deployment hook, or observability issue can therefore enter
  the same program and request a different desired outcome.
- Actions become local and agent commands only when the workflow deliberately
  re-exports them. `effect-ci list` shows that narrow public surface and `effect-ci run check`
  invokes a target with all of its prerequisites. Internal checkout, install, and
  deployment actions stay private by default.
- Bare `effect-ci` prints help, including list/plan/Mermaid usage and configured project
  targets, without executing or initializing a project.
- `effect-ci run test build` creates an on-demand parallel workflow from exported
  actions, sharing their declared prerequisites once. All targets are validated
  before execution. `effect-ci run` always runs where it is invoked; `effect-ci push`
  runs the commit on the host. Check host access with `effect-ci doctor`.
- Running `effect-ci run` with no target executes the default workflow using the local event
  adapter. This is useful for full local validation, but agents can choose the smallest
  exported action instead of pretending to emit a GitHub event.
