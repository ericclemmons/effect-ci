# Walkthrough

Take a React app with a Worker API from zero to a deploy you approve from the
terminal, on your own Cloudflare account. Steps 1–3 run on your machine with no
accounts. Output is trimmed; `<…>` values vary.

Prerequisites: Git, Node 24.11+ or 26+, and pnpm.

## 1. Install Effect CI

As on the [Install](../../README.md#install) page:

```sh
pnpm add --global effect-ci cf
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

```console frame="terminal" tab="Agent"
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

`ci plan` shows what a command will run, in what order, before anything runs.
`--format` draws the same graph for other tools:

```console frame="terminal" tab="Text"
$ ci plan build
CI plan: walkthrough/build
Environment: development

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

```console frame="terminal" tab="JSON"
$ ci plan build --format=json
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

Caching is built in. Run the build:

```console frame="terminal"
$ ci run build
$ tsc -b ⚡ cached

$ vp build ⚡ cached
…
vp run: 2/2 cache hit (100%), 2/2 successful, 1.84s saved.

CI execution summary: walkthrough/build
Environment: development

✓ checkout
✓ install depends on checkout
✓ build depends on install
```

Vite+ traced the files each command read, so there are no cache keys to write.
The cache follows file contents, not timestamps. `touch` changes nothing:

```console frame="terminal"
$ touch worker/index.ts
$ ci run build
$ tsc -b ⚡ cached
$ vp build ⚡ cached
```

Change the file, and the commands that read it run again:

```console frame="terminal"
$ echo "// Effect Days" >> worker/index.ts
$ ci run build
$ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
$ vp build ○ cache miss: 'worker/index.ts' modified, executing
```

Steps you write cache too. A step replays as a whole when nothing it read has
changed. An approval replays only when every step before it replayed
([see it](#10-interactive-or-agent-approvals)).

Commit it:

```sh
git commit -am "feat: Say Effect Days"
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
ci setup
```

Setup deploys the `effect-ci` release this app installed, so the host and your
CLI run the same release. It also creates the host's API credentials, including
a long-lived account token that deploys from `main`
([self-hosting](../../apps/effect-ci/SELF-HOST.md)).

## 6. Log in

You, or anyone on your team, use CI remotely by logging in to the host:

```console frame="terminal"
$ ci login https://effect-ci.<subdomain>.workers.dev
git now signs in to https://effect-ci.<subdomain>.workers.dev with effect-ci (credential.https://effect-ci.<subdomain>.workers.dev.helper)
```

`ci login` makes `ci` Git's credential helper for the host, so plain Git works
([how](../../packages/cli/README.md#push-to-your-host)). Make the host your
`origin`:

```sh
git remote add origin https://effect-ci.<subdomain>.workers.dev/git/walkthrough.git
```

## 7. Run CI on push

Create `.agents/ci.ts`. `CI.workspace` is this run's checkout with dependencies
installed, once per run. `CI.all` runs lint and build side by side on it:

[`.agents/ci.ts`](./tutorial/ci.push.ts "source")

```console frame="terminal"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
```

Commit and push with Git. The run streams back to your terminal:

```console frame="terminal"
$ git add .
$ git commit -m "ci: Lint and build"
$ git push --set-upstream origin main
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (nothing yet)
remote: effect-ci: main <commit>: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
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
$ vp lint ○ cache miss: 'worker/index.ts' modified, executing

  × typescript(TS2322): Type 'string' is not assignable to type 'number'.
    ╭─[worker/index.ts:14:14]
 13 │ // Effect Days
 14 │ export const port: number = "8787";
    ·              ────
    ╰────

Found 0 warnings and 1 error.
Error [CI_COMMAND_FAILED]: Command failed (1): pnpm lint
```

Commit it and push anyway. Main rejects the push:

```console frame="terminal"
$ git commit -am "chore: Break the port"
$ git push
remote: effect-ci: ✗ main was not updated: <commit> did not pass
 ! [remote rejected] main -> main (checks failed (https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…))
```

Main stays on the last commit that passed. Undo yours:

```sh
git reset --hard HEAD~1
```

## 9. Ship with a human in the loop

Add a deploy that waits for lint and build, then asks you:

[`.agents/ci.ts`](./tutorial/ci.walkthrough.ts "source {16,19-22,24}")

Admittedly, this looks pretty clean. `CI.Approval` asks a person before the
deploy runs. `CI.secret` gives the commands after it
`process.env.CLOUDFLARE_API_TOKEN`, and keeps the value out of logs.
`cf deploy --prebuilt` deploys the files `build` made, without building again.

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
  secrets: CLOUDFLARE_API_TOKEN
  $ cf deploy --prebuilt
```

```console frame="terminal" tab="Mermaid"
$ ci plan --format=mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  approval_deploy{"Ship it?"}
  step_deploy["deploy"]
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
  "4" [label="deploy"];
  "0" -> "1" [label="dependency"];
  "0" -> "2" [label="dependency"];
  "1" -> "3" [label="dependency"];
  "2" -> "3" [label="dependency"];
  "3" -> "4" [label="approved"];
}
```

```console frame="terminal" tab="JSON"
$ ci plan --format=json
{
  …
  "graph": {
    "nodes": [
      { "id": "install", "kind": "step", "label": "install" },
      { "id": "build", "kind": "step", "label": "build" },
      { "id": "lint", "kind": "step", "label": "lint" },
      { "id": "deploy approval", "kind": "approval", "label": "Ship it?", "status": "planned" },
      { "id": "deploy", "kind": "step", "label": "deploy" }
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
  step_deploy["deploy"]
  step_install --> step_build
  step_install --> step_lint
  step_build --> approval_deploy
  step_lint --> approval_deploy
  approval_deploy -- approved --> step_deploy
```

Commit and push. The run pauses and asks; answer `y`:

```console frame="terminal"
$ git add .
$ git commit -m "ci: Ship with approval"
$ git push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 404de01 on main (9464444)
remote: effect-ci: main 404de01: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…
remote: effect-ci:   Answer: POST {"decision":"approved"} or {"decision":"rejected"} to https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…/approvals/…
Ship it? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: https://walkthrough.<subdomain>.workers.dev
remote: effect-ci: ✓ main 404de01: checks passed
remote: effect-ci: ✓ main → 404de01
   9464444..404de01  main -> main
```

Open the URL and click **Name from API**.

While it waits, the host snapshots the workspace and frees the container. Press
Enter to leave it waiting and answer later from the run page
([how](../../packages/cli/README.md#approvals)). Answer `n` and nothing deploys;
the push fails with the run.

## 10. Interactive or agent approvals

A local run asks the same question in your terminal. An agent has no terminal,
so `ci` tells it how to answer:

```console frame="terminal" tab="Human"
$ ci run
$ vp lint
$ tsc -b ⚡ cached
$ vp build ⚡ cached
…
Found 0 warnings and 0 errors.

⏸ Approval requested: Ship it?
  Lint and build passed.
Ship it? [y/N] n
Error [CI_APPROVAL_REJECTED]: deploy was rejected
```

```console frame="terminal" tab="Agent"
$ ci run
Error [CI_APPROVAL_UNAVAILABLE]: deploy waits for approval: Ship it?
  Lint and build passed.
🤖 To approve, rerun with EFFECT_CI_APPROVAL_DEPLOY=approved ci run, or EFFECT_CI_APPROVAL=approved for every step
```

A local run can't wait, so Enter rejects, the same as `n`.

Answer `y`, and the summary shows the approval as its own step:

```console frame="terminal"
$ ci run
…
Ship it? [y/N] y
…
✓ install
✓ build depends on install
✓ lint depends on install
✓ Ship it? depends on build, lint
✓ deploy if approved
```

Run it again and it asks again. Vite+ replayed the commands inside build and
lint, but the steps themselves ran, so the approval can't assume nothing
changed. An approval replays only when every step before it replayed.
`--force` runs everything for real, approval included:

```console frame="terminal"
$ ci run --force
$ tsc -b ⊘ cache disabled
$ vp lint ⊘ cache disabled
$ vp build ⊘ cache disabled
…
⏸ Approval requested: Ship it?
  Lint and build passed.
Ship it? [y/N] y
…
✓ Ship it? depends on build, lint
✓ deploy if approved
```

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

In `index.html`, change `<title>walkthrough</title>` to `<title>Effect Days</title>`.
`ci merge` lands only what the host already has, so it refuses uncommitted or
unpushed work:

```console frame="terminal"
$ ci merge
Error [CI_BRANCH_DIRTY]: You have uncommitted changes. Commit them and git push, then ci merge.

$ git commit -am "feat: Retitle the page"
$ ci merge
Error [CI_BRANCH_OUT_OF_SYNC]: origin doesn't have retitle at c67b132. Run git push, then ci merge.
```

Push the branch, then merge. Your branch's checks don't need to pass first;
main's do:

```console frame="terminal"
$ git push --set-upstream origin retitle
$ ci merge
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (404de01)
remote: effect-ci: main <commit>: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…
remote: effect-ci: ⏸ Approval requested: Ship it?
Ship it? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
```

Main gets one commit, named after the branch, listing its commits. Lint already
passed on the host for these files, so it replays
([receipts](../../apps/effect-ci/SELF-HOST.md#the-host-reuses-its-own-passes)).
To reuse signed passes outside the host, see [Reuse verified checks](../verification-evidence).

## 12. Roll back a failed deploy

A step can carry its own undo. When it fails after its retries, or a later step
fails, Effect CI runs the rollback once and still reports the original failure.
This deploy fails after a second:

[`.agents/ci.ts`](./tutorial/ci.rollback.ts "source {16}")

```console frame="terminal"
$ ci plan
○ install
  $ pnpm install --frozen-lockfile
○ deploy depends on install
  $ sleep 1 && exit 1
○ rollback depends on install rolls back deploy
  $ echo "triggered the rollback"

$ ci run
triggered the rollback
Error [CI_COMMAND_FAILED]: Command failed (1): sleep 1 && exit 1
```

To rerun one failed step and only what depends on it, see
[Rerun only affected checks](../dependency-aware-reruns).

## 13. Deploy only on change

Build only when the app changed, and deploy only from main and only when the
build output changed:

[`.agents/ci.ts`](./tutorial/ci.changed.ts "source {19,23,25}")

- `source.changed(…)` compares the pushed commits. A push that only touches
  `README.md` builds nothing.
- `workspace.changed(…)` compares the build output with the last deploy.
- `event.ref` is the branch. A branch builds, and only main deploys:

```console frame="terminal"
$ git switch retitle
$ ci run
…
CI execution summary: walkthrough
Environment: development

✓ install
✓ build depends on install
```

> [!NOTE]
> A local run has no pushed commits or last deploy to compare with, so both
> checks report a change. On your host, the push supplies the commits. For a
> local deploy baseline, see [Skip a deploy when the built files are unchanged](../deploy-changed-output).

## Next

- [All examples](../README.md)
