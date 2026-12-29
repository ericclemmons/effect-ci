# Effect CI host

Your Git remote on Cloudflare: a push runs its checks as Cloudflare Workflows, and
`main` moves only when they pass. Project commands run in Containers, not in the host.
It needs no GitHub App. Slack is optional ([notifications](../../examples/notifications/README.md)).

- [Try the Vite walkthrough](../../examples/walkthrough/README.md).
- [Deploy your own host](./SELF-HOST.md): one command, Artifacts-only, behind Cloudflare Access.
- [Keep GitHub](../../examples/github-actions-bridge/README.md): a GitHub Actions job runs `effect-ci push`.
- [Keep GitHub Actions YAML with the optional runner](../github-actions-runner/README.md).

## This repository's CI/CD

The [root workflow](../../.agents/ci.ts) installs, checks, tests and builds this repository,
and tests and builds the tutorial. On a commit the host landed on `main` it then deploys the
host itself (`deploy host`). GitHub Actions runs the same checks on pull requests.
The tutorial under `examples/walkthrough` and the test hosts under `test/apps` are tested,
never deployed automatically.

Cloudflare credentials stay in the host Worker. The container's outbound HTTPS proxy adds
them only for a deploy's requests; the container itself holds dummy values.

## Container capacity

The host gives each Container 4 vCPU, 4 GiB RAM and 10 GB disk
([instance size](./SELF-HOST.md#instance-size)). That matches a public GitHub Linux
runner's CPU, with less RAM (GitHub provides 16 GB) and less disk (GitHub provides
14 GB). Hardware sizing does not imply the same preinstalled tools or performance.

Each check gets its own Container, like a GitHub job:
up to 20 of a run's checks at once (`EFFECT_CI_RUN_CONTAINERS`, GitHub Free's
concurrent-job limit), plus the one that plans the run.

## Host configuration

[SELF-HOST.md](./SELF-HOST.md) deploys the host.
It runs each check of a push in its own Container:

1. `project workflow` checks out the commit, installs dependencies and plans the
   project with the same CLI (`effect-ci plan --format=json`, and `effect-ci list`
   for the action names). It discovers `.agents/ci.ts` or conventional
   package scripts at the repository root by default.
2. Each check (an action nothing else runs on its way) starts its own Container,
   checks the commit out, installs and runs `effect-ci run <check>`.
   Checks the project ordered (`after`) wait for each other.

The host Worker never imports repository workflow code: the plan
comes back from a Container as JSON. A workflow that throws while it is planned fails
the run, and nothing runs. A check that isn't exported runs by its id (`effect-ci run --step <id>`). A workflow
that creates a check inside its own body runs whole in the planning Container, as one action:
create steps outside the workflow, so each gets its own Container. If one of its steps
declares a secret, it doesn't run at all: every step in that Container could read it. For now the
same goes for a workflow in which more steps follow one that returns a value (other than a workspace):
use that value inside a step. A step's Container also runs the steps it yields: a deploy that yields a build runs it next to its token.

[Host program](./src/standalone-program.ts#symbol=standaloneProgram "source")

### Push without GitHub

The host is one Worker. [SELF-HOST.md](./SELF-HOST.md)
deploys it from npm and locks it behind Cloudflare Access with `ci setup`; then push
any project to [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/)
instead of GitHub:

```sh
ci push
```

The host is the Git remote: `/git/<repo>.git` serves Git's smart HTTP behind
Cloudflare Access and forwards it to the repository in the host's Artifacts
namespace (the Worker name) with tokens that expire within 10 minutes; the first push
creates the repository. After a push the host starts each pushed commit's run
(`artifacts-<repo>-<commit>-<hash>`) and streams it on Git's progress channel, so `git push`
and `effect-ci push` are the same thing. Nobody deletes or force-pushes the default branch, and its pushes land one
at a time, rebased when it moved. `CI.protect` does that for other branches. With `CI.mergeQueue()` in `ci.ts`, a push waits in the branch's merge queue on `refs/effect-ci/queue/<branch>/<sha>` and runs as a
`MergeQueue` event (no deploy credentials; `ref` is the queue ref). The host moves the
branch only when that run passed, then starts the branch's own `Push` run
(`artifacts-landed-<repo>-<commit>-<hash>`): it takes the queue's passes, and deploys run there (see [Push to your host](../../packages/cli/README.md#push-to-your-host)).
When no check would run, the queue and `main` each take their last green run's result and start none.
See the [Git endpoint](./src/git-endpoint.ts "source").

The host's `ArtifactsPushWorkflow` is still subscribed to `cf.artifacts.repo.pushed`
events for the whole namespace (in the [host infrastructure](./infrastructure.ts#symbol=hostStack "source")),
so a push made straight to Artifacts with an account token starts its run too.
Such a push to the default branch is taken back: the branch returns to where it
was within about five seconds, and the commit's run lands it when it passes.
The host mints a 10-minute read token for each run's checkout; it simply expires.

Without an authored workflow, the run uses the package's `check`,
`lint`, `test` and `build` scripts, each in its own Container.

A push to a feature branch supersedes per check, by inputs: a `BranchCoordinator`
Durable Object per repository and branch hands the new commit to the run in flight.
Each check runs traced (`effect-ci-trace`), so a new commit cancels only the checks
whose reads it changed; the others keep running and count for it, and a passed check
whose traced reads are unchanged can be reused. The default branch never cancels. See [supersede by inputs](../../examples/supersede-by-inputs/README.md#on-the-effect-ci-host). See the [push dispatcher](./src/artifacts-push.ts "source")
and the [CLI push](../../packages/cli/src/push.ts "source").

For Vite+ task caching, prefer pnpm. The default transport restores
`node_modules/.vite/task-cache` before installation, but npm's frozen `npm ci`
install deletes it. npm builds can succeed without reusing task results; see the
[npm task-cache limitation](../../examples/node-npm/README.md#task-cache-limitation).

## Slack and approvals

A project's own workflow posts to Slack and asks for approvals
([Slack setup](./SELF-HOST.md), [notifications example](../../examples/notifications/README.md)).

The [release-manager test host](../../test/apps/release-manager/README.md) keeps the
experimental sampling and rollback work. It isn't part of the host.

## Diagnostics

[Structured logs](../../packages/cloudflare/src/wobs-logging.md) retain workflow,
step and retry context. [Checkpoint handling](../../packages/cloudflare/src/action-checkpoints.md)
distinguishes an uncertain acknowledgement from an unapplied operation.
