# Walkthrough

Take a React app with a Worker API from zero to a deploy you approve from the
terminal, on your own Cloudflare account, and clean it all up again. Steps 1–4
run on your machine with no accounts. Output is trimmed; `<…>` values vary.

Prerequisites: Git, Node 24.11+ or 26+, and pnpm.

## 1. Install Effect CI

As on the [Install](../../README.md#install) page:

```sh tab="npm"
npm i -g cf effect-ci
```

```sh tab="pnpm"
pnpm add -g effect-ci cf --allow-build=workerd --config.minimum-release-age=0
```

`ci` is Effect CI. In a project that installs `effect-ci`, the global `ci` runs
the project's copy. `cf` is the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/),
for signing in and deploying.

## 2. Get the app

Each line is one step:

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare walkthrough
cd walkthrough
pnpm install
git init --initial-branch=main
git add .
git commit -m "feat: Create the app"
```

[The template](../vite-react-cloudflare/README.md) is a Vite+ React app, a Worker
under `/api/`, and `effect-ci` as a dev dependency. It has no CI configuration.
The name in `package.json`, `walkthrough`, is also the Worker's name and the
start of your app's address.

## 3. Zero-config tasks

Out of the box, your `package.json` scripts are CI commands. Run them through
`ci`, so you don't need to remember whether a project uses pnpm, npm or Vite+:

```console frame="terminal" tab="Human"
$ ci list
Workflow: walkthrough
Run commands:
  ci run build
  ci run dev
  ci run lint
  ci run preview
```

```console frame="terminal" tab="Agent output"
$ ci list
{
  "schemaVersion": 1,
  "ok": true,
  "command": "list",
  "workflow": "walkthrough",
  "targets": [
    "build",
    "dev",
    "lint",
    "preview"
  ],
  "commands": [
    "ci run build",
    "ci run dev",
    "ci run lint",
    "ci run preview"
  ]
}
```

Coding agents get JSON without a flag. `ci` detects them.

`ci plan` shows what will run, in what order, before anything runs. With no
target it plans every script:

```console frame="terminal"
$ ci plan
○ checkout
○ install depends on checkout
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm run build
○ dev depends on install
  $ pnpm run dev
○ lint depends on install
  $ pnpm run lint
○ preview depends on install
  $ pnpm run preview
```

Name a target, and the plan keeps only it and what it needs. `--format` draws
the same graph for other tools:

```console frame="terminal" tab="Text"
$ ci plan build
○ checkout
○ install depends on checkout
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm run build
```

```console frame="terminal" tab="Mermaid"
$ ci plan build --format=mermaid
flowchart LR
  step_checkout["checkout"]
  step_install["install"]
  step_build["build"]
  step_checkout --> step_install
  step_install --> step_build
```

```console frame="terminal" tab="DOT"
$ ci plan build --format=dot
digraph "walkthrough/build" {
  "0" [label="checkout"];
  "1" [label="install"];
  "2" [label="build"];
  "0" -> "1" [label="dependency"];
  "1" -> "2" [label="dependency"];
}
```

```console frame="terminal" tab="Agent output"
$ ci plan build
{
  "schemaVersion": 1,
  "ok": true,
  "command": "plan",
  "target": "build",
  "workflow": "walkthrough/build",
  "plan": { "workflowId": "walkthrough/build", "nodes": [ … ] },
  "graph": {
    "nodes": [
      { "id": "checkout", "kind": "step", "label": "checkout" },
      { "id": "install", "kind": "step", "label": "install" },
      { "id": "build", "kind": "step", "label": "build" }
    ],
    "edges": [
      { "from": "checkout", "to": "install", "kind": "dependency" },
      { "from": "install", "to": "build", "kind": "dependency" }
    ]
  }
}
```

## 4. Automatic caching

Caching is built in. Build twice, and the second build replays:

```console frame="terminal"
$ ci run build
$ tsc -b ⚡ cached
$ vp build ⚡ cached
…
vp run: 2/2 cache hit (100%), 2/2 successful.

✓ checkout
✓ install depends on checkout
✓ build depends on install
```

Vite+ traces the files a command reads, so there are no cache keys to write.
The cache follows file contents, not timestamps. `touch` changes nothing:

```console frame="terminal"
$ touch worker/index.ts
$ ci run build
$ tsc -b ⚡ cached
$ vp build ⚡ cached
```

Change what the API returns:

```diff lang="ts" title="worker/index.ts"
       return Response.json({
-        name: "Cloudflare",
+        name: "Walkthrough",
       });
```

The commands that read the file run again:

```console frame="terminal"
$ ci run build
$ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
$ vp build ○ cache miss: 'worker/index.ts' modified, executing
```

Commit it:

```sh
git commit -am "feat: Name the API"
```

> [!TIP]
> Already cache with Turborepo or Vite+ tasks? Effect CI keeps those caches
> between runs on Cloudflare, with no cache keys:
> [Turborepo](../turborepo-cache), [Vite+](../vite-plus-cache).

## 5. Self-host

Self-host your CI securely, on your own Cloudflare account behind Cloudflare
Access. It needs the Workers Paid plan:

```sh
cf auth login
cf whoami          # the account that gets the host
ci setup --deploy-from-main
```

Not the account you want? `cf auth login --force`, and choose again. If it lists
several, name one first: `export CLOUDFLARE_ACCOUNT_ID=<id>`.

Setup takes about a minute. It deploys the `effect-ci` release you installed, opens
a browser tab to sign you in, and adds the Git remote `cloudflare`.
`--deploy-from-main` gives each run on `main` its own 30-minute deploy token,
which never enters the container ([self-hosting](../../apps/effect-ci/SELF-HOST.md)).

On an account whose members can't sign in with Cloudflare yet, setup asks first:

```console frame="terminal"
Add it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too. [y/N]
```

**Enter** changes nothing in the account: only you can sign in, with a code by
email. **`y`** lets every member of the account in.

| If setup stops with                    | Type                                |
| -------------------------------------- | ----------------------------------- |
| `signing in failed`                    | the `ci login …` line it prints     |
| `The Worker was modified concurrently` | `ci setup --deploy-from-main` again |

## 6. Log in

Setup signed you in. Anyone else on your team does it once:

```console frame="terminal"
$ ci login https://effect-ci-walkthrough.<subdomain>.workers.dev
git now signs in to https://effect-ci-walkthrough.<subdomain>.workers.dev with effect-ci (credential.https://effect-ci-walkthrough.<subdomain>.workers.dev.helper)
Signed in to https://effect-ci-walkthrough.<subdomain>.workers.dev. Next: git push (or ci push)
```

`ci login` makes `ci` Git's credential helper for the host, so plain Git works
([how](../../packages/cli/README.md#push-to-your-host)).

## 7. Run CI on push

Create `.agents/ci.ts`. `CI.workspace` is
this run's checkout with dependencies installed, once per run. `CI.all` runs
lint and build side by side on it:

[`.agents/ci.ts`](./tutorial/ci.push.ts "source {15}")

Yield them one after another instead, and build waits for lint:

```console frame="terminal" tab="CI.all([lint, build])"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
```

```console frame="terminal" tab="yield* lint; yield* build"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ lint depends on install
  $ pnpm lint
○ build depends on install after lint
  $ pnpm build
```

When one fails, `CI.all` still lets the other finish and reports both. With
`failFast: true`, the first failure stops the rest:

```console frame="terminal" tab="CI.all([lint, build])"
$ ci run
$ vp lint
$ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
…
Error [CI_WORKFLOW_FAILED]: 2 steps failed:
  Command failed (1): pnpm lint
  Command failed (2): pnpm build
```

```console frame="terminal" tab="CI.all([lint, build], { failFast: true })"
$ ci run
$ vp lint
$ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
worker/index.ts:13:14 - error TS2322: Type 'string' is not assignable to type 'number'.
Error [CI_COMMAND_FAILED]: Command failed (2): pnpm build
```

Commit and push with Git. The push waits for the checks, moves main, then
follows main's own run. The first push after a setup takes about 3 minutes, because
the host's machines start from nothing. Later ones take about a minute:

```console frame="terminal"
$ git add .
$ git commit -m "ci: Lint and build"
$ git push --set-upstream cloudflare main
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (nothing yet)
remote: effect-ci: main <commit>: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-<commit>
remote: effect-ci: still running (40s)
…
remote: effect-ci: ✓ lint: passed
remote: effect-ci: ✓ build: passed
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
remote: effect-ci: <commit> on main: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-<commit>
remote: effect-ci: ✓ lint: reused
remote: effect-ci: ✓ build: reused
remote: effect-ci: ✓ <commit> on main: checks passed
 * [new branch]      main -> main
```

No YAML and no runner: the host ran the graph you planned.

## 8. Protect main on push

Main moves only to a commit that passed. Add a deliberate type error:

```sh
echo 'export const port: number = "8787";' >> worker/index.ts
```

Lint type-checks, so it fails:

```console frame="terminal"
$ ci run lint
$ vp lint
  × typescript(TS2322): Type 'string' is not assignable to type 'number'.
    ╭─[worker/index.ts:13:14]
 12 │ };
 13 │ export const port: number = "8787";
    ·              ────
    ╰────
Found 0 warnings and 1 error.
Error [CI_COMMAND_FAILED]: Command failed (1): pnpm lint
```

Commit it and push anyway. Main rejects the push:

```console frame="terminal"
$ git commit -am "chore: Break the port"
$ git push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (<commit>)
…
remote: effect-ci: Error [CI_COMMAND_FAILED]: Command failed (1): pnpm lint
remote: effect-ci: worker/index.ts(13,14): error TS2322: Type 'string' is not assignable to type 'number'.
remote: effect-ci: ✗ main was not updated: <commit> did not pass
 ! [remote rejected] main -> main (checks failed (https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-<commit>))
```

Main stays on the last commit that passed. Undo yours:

```sh
git reset --hard HEAD~1
```

## 9. Ship with a human in the loop

Add a deploy for main that waits for lint and build, then asks you:

[`.agents/ci.ts`](./tutorial/ci.walkthrough.ts "source {16-17,19-22,24-25,31}")

`CI.when` deploys only from main; branches just lint and build.
`CI.Approval` asks a person before the deploy runs. `CI.env` gives the
commands after it `CLOUDFLARE_API_TOKEN`, and keeps the value out of logs. On
your host, a run on `main` gets a short-lived token. `cf deploy --prebuilt` deploys the files `build` made, without building
again.

The approval is its own node in the plan, with an `approved` edge to the deploy:

```console frame="terminal" tab="Text"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
⏸ Ship it? depends on build, lint
○ deploy if approved
  if: ref in [refs/heads/main]
  secrets: CLOUDFLARE_API_TOKEN
  $ pnpm exec cf deploy --prebuilt
```

```console frame="terminal" tab="Mermaid"
$ ci plan --format=mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  approval_deploy{"Ship it?"}
  step_deploy["deploy (conditional)"]
  step_install --> step_build
  step_install --> step_lint
  step_build --> approval_deploy
  step_lint --> approval_deploy
  approval_deploy -- approved --> step_deploy
```

```console frame="terminal" tab="DOT"
$ ci plan --format=dot
digraph "walkthrough" {
  "0" [label="install"];
  "1" [label="build"];
  "2" [label="lint"];
  "3" [label="⏸ Ship it?"];
  "4" [label="deploy (conditional)"];
  "0" -> "1" [label="dependency"];
  "0" -> "2" [label="dependency"];
  "1" -> "3" [label="dependency"];
  "2" -> "3" [label="dependency"];
  "3" -> "4" [label="approved"];
}
```

```console frame="terminal" tab="Agent output"
$ ci plan
{
  …
  "graph": {
    "nodes": [
      { "id": "install", "kind": "step", "label": "install" },
      { "id": "build", "kind": "step", "label": "build" },
      { "id": "lint", "kind": "step", "label": "lint" },
      { "id": "deploy approval", "kind": "approval", "label": "Ship it?", "status": "planned" },
      { "id": "deploy", "kind": "step", "label": "deploy (conditional)" }
    ],
    "edges": [
      { "from": "install", "to": "build", "kind": "dependency" },
      { "from": "install", "to": "lint", "kind": "dependency" },
      { "from": "build", "to": "deploy approval", "kind": "dependency" },
      { "from": "lint", "to": "deploy approval", "kind": "dependency" },
      { "from": "deploy approval", "to": "deploy", "kind": "approved" }
    ]
  }
}
```

```mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  approval_deploy{"Ship it?"}
  step_deploy["deploy (conditional)"]
  step_install --> step_build
  step_install --> step_lint
  step_build --> approval_deploy
  step_lint --> approval_deploy
  approval_deploy -- approved --> step_deploy
```

Commit, and push with `ci push`. Main moves once lint and build pass. Then
main's run asks, after a minute or two in all; answer `y`:

```console frame="terminal"
$ git add .
$ git commit -m "ci: Ship with approval"
$ ci push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 543ab1d on main (d6e673d)
remote: effect-ci: main 543ab1d: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-543ab1d…
remote: effect-ci: ✓ main 543ab1d: checks passed
remote: effect-ci: ✓ main → 543ab1d
remote: effect-ci: 543ab1d on main: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-543ab1d…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-543ab1d…
remote: effect-ci:   Answer: POST {"decision":"approved"} or {"decision":"rejected"} to https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-543ab1d…/approvals/hosted-ci%3Adeploy%3Adeploy
Approve? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ 543ab1d on main: checks passed
   d6e673d..543ab1d  HEAD -> main
```

Your app is live, about half a minute after your answer. Its **Name from API** button calls the Worker under `/api/`,
and shows the name you set in step 4:

```console frame="terminal"
$ curl https://walkthrough.<subdomain>.workers.dev/api/
{"name":"Walkthrough"}
```

While it waits, the host snapshots the workspace and frees the container.

- **`y`** deploys.
- **`n`** deploys nothing. Main keeps the commit, and `ci push` exits 1.
- **Enter** leaves it waiting. Answer later from the **Run** link
  ([how](../../packages/cli/README.md#approvals)). The push keeps following;
  Ctrl-C is safe, since main already moved.

Only `ci push` and `ci merge` in a terminal ask. A plain `git push` prints the
**Run** link to answer from.

## 10. Interactive or agent approvals

A local run asks the same question in your terminal. An agent has no terminal,
so `ci` tells it how to answer:

```console frame="terminal" tab="Human"
$ ci run
$ vp lint ⚡ cached
$ tsc -b ⚡ cached
$ vp build ⚡ cached
…
⏸ Approval requested: Ship it?
  Lint and build passed.
Approve? [y/N] n
Error [CI_APPROVAL_REJECTED]: deploy was rejected
```

```console frame="terminal" tab="Agent output"
$ ci run
{
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "CI_APPROVAL_UNAVAILABLE",
    "message": "deploy waits for approval: Ship it?\n  Lint and build passed.\n🤖 To approve, rerun with EFFECT_CI_APPROVAL_SHIP_IT=approved ci run, or EFFECT_CI_APPROVAL=approved for every step",
    "details": {
      "decision": "unavailable",
      "stepId": "deploy",
      "approval": { "id": "SHIP_IT", "title": "Ship it?", "environment": "EFFECT_CI_APPROVAL_SHIP_IT" }
    }
  },
  "workflow": "walkthrough",
  "steps": { "passed": ["install", "build", "lint"], "failed": ["deploy"], "skipped": [], "notRun": [] },
  "plan": { … }
}
```

A local run can't wait, so Enter rejects, the same as `n`. To deploy from your
machine, set `CLOUDFLARE_API_TOKEN`, allow it with
`EFFECT_CI_ENV=CLOUDFLARE_API_TOKEN` ([CI.env](../../packages/ci/SECRET.md#cienv)),
and answer `y`.

Run it again and it asks again. Vite+ replayed the commands inside build and
lint, but the steps themselves ran, so the approval can't assume nothing
changed. An approval replays only when every step before it replayed
([replay an approval](../../packages/ci/WORKSPACE.md)). `--force` runs
everything for real, approval included.

To ask in the middle of a step, after a preview, see
[Ask for approval in the middle of a step](../approval-split).

> [!TIP]
> Answer in Slack or Discord. They are host settings, so `.agents/ci.ts` stays
> the same: on a host with Slack connected, `approval.request(…)` becomes a card
> with Approve and Reject buttons ([Approve a release in Slack](../cloudflare-hitl-release),
> [setup](../../apps/effect-ci/README.md#discord--slack-notifications-and-hitl)).
> `ci setup` doesn't connect Slack yet.

## 11. Agent-friendly merge queues

Work on a branch, then land it on main as one commit. Pushes to main wait in
line, and the host rebases a commit built on an older main:

```sh
git switch -c retitle
```

```diff lang="html" title="index.html"
-    <title>walkthrough</title>
+    <title>Walkthrough</title>
```

`ci merge` lands only committed work, so it refuses uncommitted changes:

```console frame="terminal"
$ ci merge
Error [CI_BRANCH_DIRTY]: You have uncommitted changes. Commit them, then ci merge.
```

Commit, then merge. `ci merge` pushes the branch too if the host doesn't have it
yet. Main's checks decide the merge, not your branch's. Only main's run asks to
ship:

```console frame="terminal"
$ git commit -am "feat: Retitle the page"
$ ci merge
remote: effect-ci: retitle 275f16d: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-walkthrough-275f16d…
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 376f4ef on main (543ab1d)
remote: effect-ci: main 376f4ef: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-376f4ef…
remote: effect-ci: ✓ retitle 275f16d: checks passed
remote: effect-ci: ✓ main 376f4ef: checks passed
remote: effect-ci: ✓ main → 376f4ef
remote: effect-ci: 376f4ef on main: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-376f4ef…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
…
Approve? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ 376f4ef on main: checks passed
```

Main gets one commit, named after the branch, listing its commits:

```console frame="terminal"
$ git fetch cloudflare main
$ git log -1 --format='%h %s%n%b' cloudflare/main
376f4ef retitle
* feat: Retitle the page
```

Lint and build ran again: the merged commit is a new one, and another commit's pass on a branch
[doesn't count for main](../../apps/effect-ci/SELF-HOST.md#the-host-reuses-its-own-passes).

## 12. Roll back a failed deploy

A step can carry its own undo with `CI.rollback`. When a step fails after its
retries, Effect CI undoes every step that finished, newest first, and still
reports the original failure. Here `announce` says the release started, and
`deploy` fails three times:

[`.agents/ci.ts`](./tutorial/ci.rollback.ts "source {13,34-35}")

Each rollback is its own node, with a `rollback` edge from the step it undoes:

```console frame="terminal" tab="Text"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ announce depends on install
  $ echo "Release started"
○ announce rollback depends on install rolls back announce
  $ echo "Release rolled back"
○ build depends on install
  $ pnpm build
○ delete build depends on install rolls back deploy
  $ rm -rf .cloudflare/output && echo "Deleted the build"
○ deploy depends on build after announce
  $ echo "Deploying…" && exit 1
```

```console frame="terminal" tab="Mermaid"
$ ci plan --format=mermaid
flowchart LR
  step_install["install"]
  step_announce["announce"]
  step_announce_rollback["announce rollback"]
  step_build["build"]
  step_delete_build["delete build"]
  step_deploy["deploy"]
  step_install --> step_announce
  step_install --> step_announce_rollback
  step_announce -. rollback .-> step_announce_rollback
  step_install --> step_build
  step_install --> step_delete_build
  step_deploy -. rollback .-> step_delete_build
  step_build --> step_deploy
  step_announce -.-> step_deploy
```

Each retry shows, then the rollbacks run in reverse:

```console frame="terminal"
$ ci run
Release started
$ tsc -b ⚡ cached
$ vp build ⚡ cached
…
Deploying…
[deploy] ↻ attempt 1 of 3 failed, retrying
Deploying…
[deploy] ↻ attempt 2 of 3 failed, retrying
Deploying…
Deleted the build
Release rolled back
Error [CI_COMMAND_FAILED]: Command failed (1): echo "Deploying…" && exit 1
```

Back to the workflow that deploys: `git restore .agents/ci.ts`.

To rerun one failed step and only what depends on it, see
[Rerun only affected checks](../dependency-aware-reruns).

## 13. Conditional steps

You don't need a condition for "build only when the source changed": Vite+
can replay commands whose files didn't change (step 4). A condition is for a
decision about the event, like step 9's deploy from main:

[`.agents/ci.ts`](./tutorial/ci.walkthrough.ts "source {30-31}")

A plain `if` works too, but the plan can't see it: on a branch, the deploy
disappears from the plan. `CI.when` keeps it in the plan with its condition, so
you can see what would deploy before you push. Both plans are on the `retitle`
branch:

```console frame="terminal" tab="CI.when"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
⏸ Ship it? depends on build, lint
○ deploy if approved
  if: ref in [refs/heads/main]
  secrets: CLOUDFLARE_API_TOKEN
  $ pnpm exec cf deploy --prebuilt
```

```console frame="terminal" tab="if (ref === …)"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
```

On the branch, a run checks lint and build and skips the deploy:

```console frame="terminal"
$ ci run
…
✓ install
✓ build depends on install
✓ lint depends on install
– deploy after build, lint
  if: ref in [refs/heads/main]
```

## 14. Clean up

Delete the app, then the host. `ci teardown` alone only lists what it would delete:

```console frame="terminal"
$ cf workers delete walkthrough
$ ci teardown
These projects lose their host:
  walkthrough
Host effect-ci-walkthrough would remove:
…
$ ci teardown --yes
```

That deletes the host, its sign-in page and both API tokens. The code you pushed stays in
your account ([what stays](../../apps/effect-ci/SELF-HOST.md#remove-the-host)).

Using another Effect CI host too? `ci login <its address>` makes it the default again.

## Next

- [All examples](../README.md)
