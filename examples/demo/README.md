# Walkthrough

Take a React app with a Worker API from zero to a deploy you approve from the
terminal, on your own Cloudflare account. Steps 1–3 run on your machine with no
accounts. Output is trimmed; `<…>` values vary.

Prerequisites: Git, Node 24.11+ or 26+, and pnpm.

## 1. Get the app

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare walkthrough
cd walkthrough
pnpm install
git init --initial-branch=main && git add . && git commit -m "feat: Create the app"
```

[The template](../vite-react-cloudflare/README.md) is a Vite+ React app, a Worker
under `/api/`, and `effect-ci` as a dev dependency. It has no CI configuration
and no lockfile, so `pnpm install` gets the latest `effect-ci`.

## 2. See your CI before it runs

Your `package.json` scripts are already the checks:

```console frame="terminal"
$ pnpm effect-ci list
Workflow: walkthrough
Run commands:
  effect-ci run build
  effect-ci run dev
  effect-ci run lint
  effect-ci run preview

$ pnpm effect-ci plan build
CI plan: walkthrough/build

○ checkout
○ install depends on checkout
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm run build
```

Agents get the same answer as JSON:

```console frame="terminal"
$ AI_AGENT=1 pnpm effect-ci list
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
  …
```

Draw the same graph as Mermaid, or as Graphviz DOT for `dot -Tsvg`:

```console frame="terminal"
$ pnpm effect-ci plan build --format=mermaid
flowchart LR
  step_checkout["checkout"]
  step_install["install"]
  step_build["build"]
  step_checkout --> step_install
  step_install --> step_build

$ pnpm effect-ci plan build --format=dot
digraph "walkthrough/build" {
  "0" [label="checkout"];
  "1" [label="install"];
  "2" [label="build"];
  "0" -> "1" [label="dependency"];
  "1" -> "2" [label="dependency"];
}
```

> GitHub Actions: you find out what a workflow does by pushing it and reading the log.

## 3. Run it twice

```console frame="terminal"
$ pnpm effect-ci run build        # 4.8s
$ tsc -b
$ vp build
✓ built in 193ms
✓ checkout
✓ install depends on checkout
✓ build depends on install

$ pnpm effect-ci run build        # 1.1s
$ tsc -b ◉ cache hit, replaying
$ vp build ◉ cache hit, replaying
✓ build depends on install
```

Nothing to configure: Vite+ traced the files each command read. Open
`worker/index.ts`, change `"Cloudflare"` to `"Effect Days"`, and run again:

```console frame="terminal"
$ pnpm effect-ci run build
$ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
$ vp build ○ cache miss: 'worker/index.ts' modified, executing
```

Commit it: `git commit -am "feat: Say Effect Days"`.

Already cache with Turborepo or Vite+ tasks? Effect CI keeps those caches
between runs on Cloudflare, with no cache keys:
[Turborepo](../turborepo-cache), [Vite+](../vite-plus-cache).

> GitHub Actions: a fresh VM, `actions/cache` keys you write by hand, and every
> step runs again. See the [side-by-side replay](../../apps/docs/ABOUT.md) on the homepage.

## 4. Run it on your Cloudflare

Needs a Cloudflare account on the Workers Paid plan. One command deploys your
own host, behind Cloudflare Access ([self-hosting](../../apps/effect-ci/SELF-HOST.md)):

```sh
pnpm exec cf auth login
pnpm exec cf auth create effect-ci-tokens --scopes user-api-tokens.write user:read account:read
pnpm effect-ci setup --deploy-credentials
pnpm effect-ci login https://effect-ci.<subdomain>.workers.dev
```

Setup deploys the host from the `effect-ci` that step 1 installed, so the host
and your CLI run the same release. The `effect-ci-tokens` profile and
`--deploy-credentials` let step 5 deploy to your account
([details](../../apps/effect-ci/SELF-HOST.md#deploy-from-main-with-short-lived-credentials)).

Push. The run streams back to your terminal:

```console frame="terminal"
$ pnpm effect-ci push
Added Git remote cloudflare → https://effect-ci.<subdomain>.workers.dev/git/walkthrough.git
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (nothing yet)
remote: effect-ci: main <commit>: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
```

No YAML, no runner, no GitHub. The same graph you ran in step 3.

Your host is now a Git remote. `effect-ci login` made `effect-ci` Git's
credential helper for it, so plain Git works from any clone
([how](../../packages/cli/README.md#push-to-your-host)):

```console frame="terminal"
$ git clone https://effect-ci.<subdomain>.workers.dev/git/walkthrough.git && cd walkthrough
$ git push origin my-branch
remote: effect-ci: my-branch <commit>: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…
remote: effect-ci: ✓ my-branch <commit>: checks passed
 * [new branch]      my-branch -> my-branch
```

## 5. Ship with a human in the loop

Create `.cloudflare/ci/ci.ts`. `CI.all` runs lint and build side by side; deploy
waits for both, then asks you. Actions you yield one after another run in order.
`reuse: true` marks lint as side-effect free, so the host can replay a pass
(step 6):

[`.cloudflare/ci/ci.ts`](./tutorial/ci.walkthrough.ts "source {19,28,30-34}")

See the new graph:

```console frame="terminal"
$ pnpm effect-ci plan
○ checkout
○ install depends on checkout
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint
○ deploy depends on build, lint
  approval: Ship it?
  secrets: CLOUDFLARE_API_TOKEN
  $ pnpm exec cf deploy
```

`pnpm effect-ci plan --format=mermaid` draws it:

```mermaid
flowchart LR
  step_checkout["checkout"]
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  step_deploy["deploy"]
  step_checkout --> step_install
  step_install --> step_build
  step_install --> step_lint
  step_build --> step_deploy
  step_lint --> step_deploy
```

Commit and push. The run pauses and asks; answer `y`:

```console frame="terminal"
$ git add . && git commit -m "ci: Ship with approval"
$ pnpm effect-ci push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 404de01 on main (9464444)
remote: effect-ci: main 404de01: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…
remote: effect-ci:   Answer: POST {"decision":"approved"} or {"decision":"rejected"} to https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-404de01…/approvals/…
Ship it? [approve=y / reject=n / leave waiting=Enter] y
  Approved.
remote: effect-ci: https://walkthrough.<subdomain>.workers.dev
remote: effect-ci: ✓ main 404de01: checks passed
remote: effect-ci: ✓ main → 404de01
   9464444..404de01  main -> main
```

Open the URL and click **Name from API**.

While it waits, the host snapshots the workspace and frees the container. The
push keeps following the run. Press Enter to leave it waiting and answer later
from the **Answer** URL ([how](../../packages/cli/README.md#approvals)). Answer
`n` and nothing deploys; the push fails with the run. A plain `git push` prints
the same lines, without the question.

Locally the terminal asks the same question. A local run can't wait, so Enter
rejects, the same as `n`:

```console frame="terminal"
$ pnpm effect-ci run
$ vp lint --deny-warnings
$ tsc -b ◉ cache hit, replaying
$ vp build ◉ cache hit, replaying
Found 0 warnings and 0 errors.
⏸ Approval requested: Ship it?
  Lint and build passed.
Ship it? [approve=y / reject=n or Enter] n
Error [CI_APPROVAL_REJECTED]: deploy was rejected
```

Without a terminal (an agent or CI), approve ahead of time with
`EFFECT_CI_APPROVAL_DEPLOY=true`, or `EFFECT_CI_APPROVAL=approved` for every step.

**Answer in Slack.** Slack and Discord are host settings, so `ci.ts` stays the
same. On a host with Slack connected, `approval.request(…)` becomes a card with
Approve and Reject buttons ([Approve a release in Slack](../cloudflare-hitl-release)),
and Slack or Discord can get each run's status
([setup](../../apps/effect-ci/README.md#discord--slack-notifications-and-hitl)).
`effect-ci setup` doesn't connect Slack yet.

> GitHub Actions: approvals need an Environment with required reviewers, set up
> in repository settings, and you answer in the browser.

## 6. Land a branch through protected main

Main moves only to a commit that passed. Pushes to it wait in line, and the host
rebases a commit built on an older main ([how](../../packages/cli/README.md#push-to-your-host)).
Work on a branch:

```sh
git switch -c retitle
```

In `index.html`, change `<title>walkthrough</title>` to `<title>Effect Days</title>`.
Only the build reads it, so locally only `vp build` runs again:

```console frame="terminal"
$ git commit -am "feat: Retitle the page" && pnpm effect-ci run
$ vp lint --deny-warnings ◉ cache hit, replaying
$ tsc -b ◉ cache hit, replaying
$ vp build ○ cache miss: 'index.html' modified, executing
```

Land it on main as one commit:

```console frame="terminal"
$ pnpm effect-ci merge --squash
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (404de01)
remote: effect-ci: main <commit>: run https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…
remote: effect-ci: ⏸ Approval requested: Ship it?
Ship it? [approve=y / reject=n / leave waiting=Enter] y
  Approved.
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
```

Main runs its own checks, but lint already passed on the host for these files in
step 5. The host signed a receipt for that pass, so this run prints
`◆ lint … verified by the receipt for host-run:…` instead of running lint. Build
and deploy run. Any changed input runs the check again
([receipts](../../apps/effect-ci/SELF-HOST.md#the-host-reuses-its-own-passes)).
To reuse signed passes outside the host, see [Reuse verified checks](../verification-evidence).
Without `--squash`, merge fast-forwards main to your branch.

> GitHub Actions: branch protection and a merge queue are repository settings,
> and the merge queue runs every check again on the merge group.

## 7. When something fails

**Break lint.** Add `debugger;` to the first line of `fetch` in `worker/index.ts`:

```console frame="terminal"
$ pnpm effect-ci run
$ vp lint --deny-warnings ○ cache miss: 'worker/index.ts' modified, executing
  ⚠ eslint(no-debugger): `debugger` statement is not allowed
   ╭─[worker/index.ts:3:5]
 2 │   fetch(request: Request) {
 3 │     debugger;
   ·     ─────────
Found 1 warning and 0 errors.
Error [CI_COMMAND_FAILED]: Command failed (1): PATH="$PWD/node_modules/.bin:$PATH" vp run -v --cache 'lint'
```

`deploy` depends on `lint`, so there is no prompt and no deploy. Commit it and
push anyway. Main refuses the commit:

```console frame="terminal"
$ git commit -am "chore: Leave a debugger" && pnpm effect-ci push
remote: effect-ci: ✗ main was not updated: <commit> did not pass
 ! [remote rejected] main -> main (checks failed (https://effect-ci.<subdomain>.workers.dev/runs/artifacts-walkthrough-<commit>…))
```

Remove the `debugger`, commit, and push again. Lint's files match its last pass
again, so the host replays lint from that receipt, as in step 6. To rerun one
failed step and only what depends on it, see
[Rerun only affected checks](../dependency-aware-reruns).

**Roll back a deploy.** A deploy can carry its own undo. Give `CI.action` a
`rollback` action. When the deploy fails after its retries, or a later step
fails, Effect CI runs the rollback once and still reports the original failure:

[`.cloudflare/ci/actions.ts`](../rollback-compensation/.cloudflare/ci/actions.ts#symbol=deploy "source {6-7}")

In [that example](../rollback-compensation), the plan shows which step rolls
back which:

```console frame="terminal"
$ effect-ci plan
○ deploy with retries depends on checkout for compensation
  $ echo deploy
○ redeploy previous version depends on checkout for compensation rolls back deploy with retries
  $ echo rollback
```

> GitHub Actions: there is no rollback hook. A step with `if: failure()` runs
> the rollback, then the job has to fail again to keep the original failure.

## 8. Split the tests

When the test suite grows, give each shard its own action. Shards run in
parallel, each in its own container on Cloudflare, and a final action checks
that every test ran once. [Split tests across parallel jobs](../test-splitting)
deals files out round-robin; [Balance test shards](../timing-aware-splitting)
uses the last run's timings.

## Effect CI vs GitHub Actions

|                | GitHub Actions                             | Effect CI                                  |
| -------------- | ------------------------------------------ | ------------------------------------------ |
| Configuration  | YAML per workflow                          | Your scripts, or one `ci.ts`               |
| See the plan   | Push, then read the log                    | `effect-ci plan`: text, JSON, Mermaid, DOT |
| Run it locally | No                                         | `effect-ci run`                            |
| Caching        | `actions/cache` keys by hand               | Traced; nothing to configure               |
| Protected main | Branch protection and merge queue settings | Always on; `effect-ci merge`               |
| Passed checks  | Run again in the merge queue               | Replayed from a signed receipt             |
| Approval       | Environment settings, browser              | `approval.request(…)`, terminal or Slack   |
| Rollback       | An `if: failure()` step                    | `rollback` on the action                   |

The [homepage](../../apps/docs/ABOUT.md) replays one real run of each, step by step, at real speed.

## Next

- [Deploy only changed build output](../deploy-changed-output)
- [GitHub checks on pull requests](../GITHUB.md)
- [All examples](../README.md)
