# Effect CI host

Your Git remote on Cloudflare: a push runs its checks as Cloudflare Workflows, and
`main` moves only when they pass. Project commands run in Containers, not in the host.
No GitHub App and no Slack by default; the [demo host](./DEMO-HOST.md) adds both.

- [Try the Vite walkthrough](../../examples/walkthrough/README.md).
- [Deploy your own host](./SELF-HOST.md): one command, Artifacts-only, behind Cloudflare Access.
- [Deploy the complete demo host](./DEMO-HOST.md): GitHub App, Slack, repair and runner.
- [Keep GitHub Actions YAML with the optional runner](../github-actions-runner/README.md).

## This repository's CI/CD

The signed GitHub App event selects the [root workflow](../../.agents/ci.ts):
install, check, test, build, and test/build the tutorial. Main then deploys the two
product apps, `github-actions-runner` and `effect-ci`, sequentially:

```sh
pnpm build
cf workers triggers deploy --prebuilt
cf deploy --prebuilt
```

The same check suite also starts each enrolled example as its own native Workflow
(`effect-ci-examples`), checked out at the exact commit with the example directory
as its project root. Each posts a `Cloudflare / <recipe>` summary, for example
`Cloudflare / node-npm`. The `demo` row runs the walkthrough project in
`test/fixtures/demo`, like its other columns. Examples run in the unprivileged `repository` image (Node, pnpm, Git, Python and
Mise for `CI.Toolchain`) on
`standard-1` containers, with no Docker, credentials, deployment or Slack card.
An example's selection, start or CI failure stays on its own check; the monorepo
run, its deployment and the other examples continue.

Cache transport is off for examples, so each run is independent. The cache recipes
(`package-manager-cache`, `cache-policy`, `vite-plus-cache`, `turborepo-cache`)
enable their own runner policy instead. Each cache is keyed by recipe, so a later
push restores what the previous run of the same recipe stored.

[Hosted examples](./src/hosted-examples.ts#symbol=hostedExamples "source")

[Example Workflow and container cleanup](./src/example-workflow.ts#symbol=ExampleCIWorkflow "source")

There is no HMD gate or separate release broker in this path. The tutorial under
`examples/walkthrough` and test hosts under `test/apps` are tested, never automatically
deployed. Supporting GitHub Actions jobs do not hold Cloudflare deployment credentials.

Cloudflare and registry credentials stay in the host Worker's environment/memory.
The container's outbound HTTPS proxy authenticates only the authorized main deploy
commands; Node and Docker receive dummy login values and trust the runtime proxy CA.
A failed or uncertain publication is inspected, not blindly replayed.

## Container capacity

The `standalone` host gives each Container 4 vCPU, 4 GiB RAM and 10 GB disk
([instance size](./SELF-HOST.md#instance-size)). That matches a public GitHub Linux
runner's CPU, with less RAM (GitHub provides 16 GB) and less disk (GitHub provides
14 GB). Hardware sizing does not imply the same preinstalled tools or performance.

On the `standalone` host each check gets its own Container, like a GitHub job:
up to 20 of a run's checks at once (`EFFECT_CI_RUN_CONTAINERS`, GitHub Free's
concurrent-job limit), plus the one that plans the run.

## Host configuration

[SELF-HOST.md](./SELF-HOST.md) deploys the `standalone` profile (the default).
[DEMO-HOST.md](./DEMO-HOST.md) covers the `demo` profile: App, secrets, Access and CLI setup.
The `standalone` profile runs each check of a push in its own Container:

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

The `standalone` host (the default profile) is one Worker. [SELF-HOST.md](./SELF-HOST.md)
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
events for the whole namespace (Workflow `events` in [`cloudflare.config.ts`](./cloudflare.config.ts "source")),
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

The `demo` profile is the complete current host, including its connected services.
The [demo host guide](./DEMO-HOST.md) deploys this profile (`pnpm run deploy:demo`).
Its root `/capabilities` and `/runs` API also runs arbitrary caller repositories
through `RepositoryCIWorkflow`, using the existing host API token and Access
application. These runs always start at the repository root in the unprivileged
`repository` image. `/demo` and `/showcase` retain their separate policies and
workflows. A new repository does not require a new hostname or new credentials.
The [retained same-host proof](./verification/repository-head/2026-10-23.json)
records a successful `effect-ci run build --remote` for the standalone demo's exact
pushed HEAD and a real unknown-target failure. The client used automatic
`.env.local` settings and the existing credentials. Live Access and legacy demo
capabilities were checked separately; this is an execution receipt, not signed evidence.
Installing the App on all repositories grants repository access; it does not enroll
signers, deployment credentials, repair authority or reusable-check policies for them.

### 5. Run the first Workflow

After [setup](./DEMO-HOST.md#connect-and-verify), commit and push to an installed repository.
A signed `check_suite` event starts ordinary CI at the exact commit and reports
per-action checks. Explicitly enrolled preview/release branches use the signed Push
event so moving the same checked SHA between refs still creates the branch-owned
attempt. Redelivery of the same delivery ID does not create another run.
To run a commit on your host from the CLI, push it:

```sh
effect-ci push
```

`effect-ci run` always runs where you invoke it. `effect-ci doctor` is an optional,
non-dispatching check of host access.

## Trusted results and PR policy

The [trusted remote guide](./TRUSTED-REMOTE.md) records real signed test/build reuse,
remote-to-SCM verification and App PR approvals. It distinguishes retained runs from
current deployment state. Reuse retains the original execution identity; it is not
a claim that the command ran again or permission to skip arbitrary checks.

The [PR workflow](./src/workflows/pull-request.ts) composes
`inspect PR → review → approve PR`. The host supplies canonical evidence and a
journaled exact-head writer. This path does not merge a PR or bypass GitHub rules.
Inspect its plan without credentials or API writes:

```sh
effect-ci --workflow apps/effect-ci/src/workflows/pull-request.ts plan approve
```

### Enrolled demo syntax-check reuse

[Receipt and policy contracts](../../packages/cloudflare/src/trusted-runner-receipts.md)
and [retained acceptance](./TRUSTED-REMOTE.md) describe the fixed enrollment.
These are not automatic enrollment for a fresh copy of the tutorial.

## Discord / Slack notifications and HITL

[Notification setup](./DEMO-HOST.md#store-credentials) is optional and separate from
approval authority. Host policy selects which runs notify. The root CI/CD workflow
has no human gate. The [notifications example](../../examples/notifications/README.md)
shows an explicit approval action. The demo host's releases from October and November 2026,
with their approvals, are in [the history](https://github.com/ericclemmons/effect-ci/blob/eb1b5735364dd7782ba1486ac9bd7f6afdd59a79/apps/effect-ci/DEMO-RELEASE.md).

### Separate health-mediated approval lab

The [release-manager test host](../../test/apps/release-manager/README.md) and
[historical lab notebook](https://github.com/ericclemmons/effect-ci/blob/1fbbfaeaef45a265105a42eeb3078865fe620944/apps/effect-ci/README.md#separate-health-mediated-approval-lab)
retain the experimental sampling and rollback work. They are not required for CI/CD
or started by ordinary pushes. Old dispatch/reset commands are history, not demo setup.

## Repair and diagnostics

[PUBLIC-REPAIR.md](./PUBLIC-REPAIR.md) records the earlier error → verified, unmerged
repair proposal. It is not an always-on AI loop or a fresh public trigger.
The human tutorial models agentic flows without enabling paid inference.

[Structured logs](../../packages/cloudflare/src/wobs-logging.md) retain workflow,
step and retry context. [Checkpoint handling](../../packages/cloudflare/src/action-checkpoints.md)
distinguishes an uncertain acknowledgement from an unapplied operation.

The [legacy fixture](../../test/fixtures/demo/README.md) and
[original host notebook](https://github.com/ericclemmons/effect-ci/blob/1fbbfaeaef45a265105a42eeb3078865fe620944/apps/effect-ci/README.md)
retain earlier instance IDs, failures and proofs. They are not installation steps.


## Unified CLI and workload identity

This shared app handles repository OIDC enrollment, remote dispatch, status/log
reads, and short-lived Cloudflare deployment credentials. It retains the existing
monorepo, demo, showcase, repair, and repository workflow exports.

Locally, authenticate with `cloudflared access login --quiet <service-origin>`, then
run `effect-ci oidc --service <service-origin>` from the project. Commit the generated
`.cloudflare/ci/oidc.json`; it contains only the service origin and repository name.
`effect-ci doctor` and `effect-ci push` then reuse the Access identity;
a separate Effect CI API token is no longer required for these operator routes.
Existing private API profiles remain compatible.

In GitHub Actions, grant the job `id-token: write` and set the public
`EFFECT_CI_REMOTE_URL`. `effect-ci oidc` enrolls only the repository identified by the
signed job token, after verifying its GitHub App installation and allowed numeric
owner. CI enrollment does not modify the checkout. `effect-ci doctor` and
`effect-ci oidc -- <command>` request fresh identity tokens. They send no
Access credentials or stored Effect CI API token. Other repositories, mismatched
commits, and cross-repository run reads are rejected. Workloads cannot approve
releases or use operator routes.

Human routes remain behind Access. The `/api` machine routes, `/token`, and
`/revoke` bypass interactive login but authenticate verified workload identities
or revocation receipts in the Worker. GitHub and Slack webhooks retain their own
signature protocols. These are distinct audiences and permissions, not one
unrestricted token accepted everywhere.

Hosted repository runs receive an internal five-minute identity through the
host-owned process environment. It is not put into command text, snapshots, or
durable Workflow checkpoint values. `effect-ci oidc -- pnpm exec cf deploy`
exchanges it for a 15-minute Cloudflare credential and revokes that credential
when the child exits, including on failure. This internal JWT is not a public
third-party OIDC provider.

Remote-CI identity needs the GitHub App credentials, the allowed owner IDs, and a
signing key. Cloudflare deployment authority is optional: configure an account
and approved scope map only when projects need Cloudflare deployment. New Worker
creation requires account-scoped Workers Scripts Write; the old single-Worker
Editor policy cannot create a Worker. The issuer credential stays host-only.

[Repository and run authorization](./src/remote-identity.ts "source")

[OIDC operator configuration](./secrets.example.env "source")

[CLI workload identity](../../packages/cli/src/workload-auth.ts "source")

[Live shared-app enrollment, remote execution, new-Worker deployment and cleanup proof](./verification/oidc-shared-app.json "source")

[Account permission creation probe](./verification/oidc-worker-creation.json "source")
