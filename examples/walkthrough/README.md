# Walkthrough

Take a React app with a Worker API from zero to a deploy you approve from the
terminal, on your own Cloudflare account, and clean it all up again. Steps 1–4
run on your machine with no accounts. Output is trimmed; `<…>` values vary.

Prerequisites: Git, Node 22.19+, and pnpm.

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

`ci plan` shows what will run, in what order, before anything runs. Name a
target to see only it and what it needs. `--format` draws the same graph for
other tools:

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

✓ passed in <…> s                                               ran 1 · reused 1

  ⚡ build  reused: inputs unchanged
  install  0.1 s                                ███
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

The host gets a monthly budget for its Containers, $10 unless you change it. Once it
is used, new pushes are refused ([budget](../../apps/effect-ci/SELF-HOST.md#budget)):

```sh
ci setup --budget 25
```

On an account whose members can't sign in with Cloudflare yet, setup asks first:

```console frame="terminal"
Add it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too. [y/N]
```

**Enter** changes nothing in the account: only you can sign in, with a code by
email. **`y`** lets every member of the account in, with their Cloudflare login.

Someone outside the account signs in with a code by email, once you name them:
`ci setup --email them@example.com`.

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

`ci plan` shows what runs for each event. Yield them one after another instead, and
build waits for lint:

```console frame="terminal" tab="CI.all([lint, build])"
$ ci plan
▸ Push
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint

▸ Merge queue
  same as Push
```

```console frame="terminal" tab="yield* lint; yield* build"
$ ci plan
▸ Push
○ install
  $ pnpm install --frozen-lockfile
○ lint depends on install
  $ pnpm lint
○ build depends on install after lint
  $ pnpm build

▸ Merge queue
  same as Push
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
the host's machines start from nothing. Later ones are much faster:

```console frame="terminal"
$ git add .
$ git commit -m "ci: Lint and build"
$ git push --set-upstream cloudflare main
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking <commit> on main (nothing yet)
remote: effect-ci: main <commit>: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-<commit>
remote: effect-ci: still running (40s)
…
remote: effect-ci: ✓ lint: ran, its first run
remote: effect-ci: ✓ build: ran, its first run
remote: effect-ci: ✓ main <commit>: checks passed
remote: effect-ci: ✓ main → <commit>
remote: effect-ci: <commit> on main: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-<commit>
remote: effect-ci: ⚡ lint: reused from <commit>: same commit
remote: effect-ci: ⚡ build: reused from <commit>: same commit
remote: effect-ci: ✓ <commit> on main: checks passed
 * [new branch]      main -> main
```

No YAML and no runner: the host ran the graph you planned.

Now push a commit that changes nothing, then one that changes only the README:

```console frame="terminal"
$ git commit --allow-empty -m "chore: Change nothing"
$ git push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 8431eb0 on main (1de112c)
remote: effect-ci: ⚡ lint: reused from 1de112c: only the commit id changed
remote: effect-ci: ⚡ build: reused from 1de112c: only the commit id changed
remote: effect-ci: ✓ 8431eb0: checks passed (0.2 s): https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-1de112c…
remote: effect-ci: ✓ main → 8431eb0 (0.2 s)
remote: effect-ci: ✓ 8431eb0 on main: checks passed (0.1 s)
remote: effect-ci: CI 0.8 s · ci profile artifacts-queue-walkthrough-1de112c…
   1de112c..8431eb0  main -> main
$ echo "Deployed with Effect CI." >> README.md
$ git commit -am "docs: Say how it deploys"
$ git push
…
remote: effect-ci: ⚡ lint: reused from 1de112c: inputs unchanged
remote: effect-ci: ⚡ build: reused from 1de112c: inputs unchanged
remote: effect-ci: ✓ 95e9bf7: checks passed (0.3 s): https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-1de112c…
remote: effect-ci: ✓ main → 95e9bf7 (0.2 s)
remote: effect-ci: ✓ 95e9bf7 on main: checks passed (0.1 s)
remote: effect-ci: CI 0.8 s · ci profile artifacts-queue-walkthrough-1de112c…
   8431eb0..95e9bf7  main -> main
```

No check ran and no machine started. The host knows which files lint and build
read, and neither commit changed one.

## 8. Protect main on push

Main moves only to a commit that passed. Try to break it: give your coding agent
this prompt, or type the two commands yourself:

```text tab="Your agent"
Create src/port.ts with `export const port: number = "8787";`,
commit it and `git push`. Don't check it first: I want to see
main refuse it. Then read why, fix the line, and push again
until main moves.
```

```sh tab="By hand"
echo 'export const port: number = "8787";' > src/port.ts &&
  git add . && git commit -m "feat: Add port" && git push

echo 'export const port: number = 8787;' > src/port.ts &&
  git commit -am "fix: Make port a number" && git push
```

Main refuses the first push, with file and line. That is all the agent needs.
Recorded with Claude Code and effect-ci 0.1.303, trimmed; any agent that can run Git will do:

```console frame="terminal"
$ git commit -qm "feat: Add port" && git push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking ec82506 on main (95e9bf7)
remote: effect-ci: × build: failed (exit 2), src/ changed
…
remote: effect-ci:   src/port.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.
remote: effect-ci:   Everything it prints: ci run build
…
remote: effect-ci: ✗ main was not updated: ec82506 did not pass
 ! [remote rejected] main -> main (checks failed (https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-ec82506…))

Refused as expected: build and lint both fail with TS2322 because the string "8787" doesn't fit the number annotation. Fixing it to a number.

$ git commit -qam "fix: Make port a number" && git push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking eb2fc4c on main (95e9bf7)
remote: effect-ci: ✓ lint: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ build: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ main → eb2fc4c (0.3 s)
remote: effect-ci: ✓ eb2fc4c on main: already passed in the queue (0.1 s)
remote: effect-ci: CI 9.0 s · ci profile artifacts-queue-walkthrough-eb2fc4c…
   95e9bf7..eb2fc4c  main -> main

Main has moved to eb2fc4c. It took two pushes.
```

Where did that push's time go? `ci profile` shows every call of your last one (trimmed):

```console frame="terminal"
$ ci profile
commit eb2fc4c
lint ran: src/ changed
build ran: src/ changed
  start    time
   0.00    1.61  run    workflow  workflow.create → started      ████████
   0.22    0.83  lint   worker    checkout, begun by the push     ████
   0.39    0.75  build  worker    checkout, begun by the push      ████
   2.63    2.17  lint   exec      ci run lint                                 ░░░░░░░░░░░
   2.64    4.95  build  exec      ci run build                                ░░░░░░░░░░░░░░░░░░░░░░░░░
   3.32    0.92  lint   exec        $ pnpm lint                                  █████
   3.44    3.54  build  exec        $ pnpm build                                  ██████████████████
…
CI total: 8.07 s, not covered: 0.93 s
```

## 9. Push to main at the same time

Pushes to main wait in line. Make three small branches, one with a type error:

```sh
git switch -c a main
echo 'export const a = 1;' > src/a.ts
git add . && git commit -m "feat: Add a"
git switch -c b main
echo 'export const b = 2;' > src/b.ts
git add . && git commit -m "feat: Add b"
git switch -c bad main
echo 'export const bad: number = "3";' > src/bad.ts
git add . && git commit -m "feat: Add bad"
```

Push all three to main at once, as three people would. Each push writes its own log:

```sh
git push cloudflare a:main 2> a.log &
git push cloudflare b:main 2> b.log &
git push cloudflare bad:main 2> bad.log &
wait
```

`b` came first here, then `bad`, then `a` (effect-ci 0.1.303, trimmed):

```console frame="terminal" tab="b.log"
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 715bb19 on main (eb2fc4c)
remote: effect-ci: ✓ lint: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ build: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ main 715bb19: checks passed
remote: effect-ci: ✓ main → 715bb19 (0.3 s)
remote: effect-ci: CI 10.1 s · ci profile artifacts-queue-walkthrough-715bb19…
   eb2fc4c..715bb19  b -> main
```

```console frame="terminal" tab="bad.log"
remote: effect-ci: queued for main: 1 ahead of 191728c
remote: effect-ci: rebased 191728c onto 715bb19 (the queue ahead) as b47af9d; checking it
remote: effect-ci: × build: failed (exit 2), src/ changed
…
remote: effect-ci:   src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.
…
remote: effect-ci: ✗ main 191728c: checks failed: build, lint
remote: effect-ci:   build: src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.
…
remote: effect-ci: ✗ main was not updated: b47af9d did not pass
 ! [remote rejected] bad -> main (checks failed (https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-b47af9d…))
```

```console frame="terminal" tab="a.log"
remote: effect-ci: queued for main: 2 ahead of 396c44a
remote: effect-ci: rebased 396c44a onto b47af9d (the queue ahead) as 0ef2dfd; checking it
…
remote: effect-ci: b47af9d ahead did not land; checking 396c44a again without it
remote: effect-ci: rebased 396c44a onto 715bb19 (main) as 920fa84; checking it
remote: effect-ci: ✓ lint: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ build: ran, src/ changed, dependencies ready
remote: effect-ci: ✓ main → 920fa84 (0.3 s)
remote: effect-ci: 396c44a landed as 920fa84…; git fetch to see it
remote: effect-ci: CI 17.6 s · ci profile artifacts-queue-walkthrough-0ef2dfd…
```

The host rebases each commit onto the ones ahead of it and checks them at the same
time. Main still moves one commit at a time. `bad` is refused, so `a`, which was
checked on top of it, is checked again without it.

Your order may differ. The host moved main. Fetch it:

```sh
git switch main
git pull
```

## 10. Ship with a human in the loop

Add a deploy for main that waits for lint and build, then asks you:

[`.agents/ci.ts`](./tutorial/ci.walkthrough.ts "source {16-17,19-22,24-25,31}")

`CI.when` deploys only from main; branches just lint and build.
`CI.Approval` asks a person before the deploy runs. `CI.env` gives the
commands after it `CLOUDFLARE_API_TOKEN`, and keeps the value out of logs. On
your host, a run on `main` gets a short-lived token. `cf deploy --prebuilt` deploys the files `build` made, without building
again.

The approval is its own node in the plan, with an `approved` edge to the deploy:

```console frame="terminal"
$ ci plan
▸ Push to main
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

▸ Push to another branch
○ install
  $ pnpm install --frozen-lockfile
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint

▸ Merge queue
  same as Push to another branch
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
remote: effect-ci: checking 54d58de on main (920fa84)
remote: effect-ci: main 54d58de: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-queue-walkthrough-54d58de…
remote: effect-ci: ✓ lint: ran, .agents/ci.ts changed, dependencies ready
remote: effect-ci: ✓ build: ran, .agents/ci.ts changed, dependencies ready
remote: effect-ci: ✓ main 54d58de: checks passed
remote: effect-ci: ✓ main → 54d58de (0.3 s)
remote: effect-ci: 54d58de on main: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-54d58de…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-landed-walkthrough-54d58de…
Approve? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ deploy: ran, it asks for approval each time, dependencies ready
remote: effect-ci: ✓ 54d58de on main: checks passed
   920fa84..54d58de  HEAD -> main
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
- **Enter** leaves it waiting. Answer it later with `ci approve`, or in Cloudflare's
  dashboard, on a phone too ([what to send](../../packages/cli/README.md#approvals)).
  The push keeps following; Ctrl-C is safe, since main already moved.

Only `ci push` and `ci merge` in a terminal ask. A plain `git push` prints the question, the link and the `ci approve` command.

`ci run` on your machine asks the same question. A coding agent has no terminal,
so its run stops and names the command that approves:

```sh
EFFECT_CI_APPROVAL_SHIP_IT=approved ci run
```

When a yes still counts on the next run:
[replay an approval](../../packages/ci/WORKSPACE.md). To ask after a preview:
[Ask for approval in the middle of a step](../approval-split).

## 11. Land a green branch

Work on a branch, and push it:

```sh
git switch -c retitle
```

```diff lang="html" title="index.html"
-    <title>walkthrough</title>
+    <title>Walkthrough</title>
```

```console frame="terminal"
$ git commit -am "feat: Retitle the page"
$ git push cloudflare retitle
remote: effect-ci: retitle 07ef611: run https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-walkthrough-07ef611…
remote: effect-ci: ⚡ lint: reused from 54d58de: inputs unchanged
…
remote: effect-ci: ✓ retitle 07ef611: checks passed
```

Lint doesn't read `index.html`, so only build ran. Then land that same commit on main.
Its checks already passed, so they don't run again. Only main's run asks to ship:

```console frame="terminal"
$ git switch main
$ git merge --ff-only retitle
$ ci push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 07ef611 on main (54d58de)
remote: effect-ci: ⚡ lint: reused from 07ef611: same commit
remote: effect-ci: ⚡ build: reused from 07ef611: same commit
remote: effect-ci: ✓ 07ef611: already passed on retitle (0.3 s): https://effect-ci-walkthrough.<subdomain>.workers.dev/runs/artifacts-walkthrough-07ef611…
remote: effect-ci: ✓ main → 07ef611 (0.2 s)
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
…
Approve? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ deploy: ran, it asks for approval each time, dependencies ready
remote: effect-ci: ✓ 07ef611 on main: checks passed
```

[`ci merge`](../../packages/cli/README.md#land-on-main)
squashes a whole branch into one commit and lands it.

## Optional: keep GitHub

Your code, pull requests and merge button stay on GitHub. Effect CI decides whether
the check passes, on the pull request and again on main after the merge.

Give a GitHub repository your host's address and token first, then push to it:

```console frame="terminal"
$ gh repo create walkthrough --private --source .
$ gh variable set EFFECT_CI_REMOTE_URL --body https://effect-ci-walkthrough.<subdomain>.workers.dev
$ (. ~/.config/effect-ci/effect-ci-walkthrough.env && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID
$ (. ~/.config/effect-ci/effect-ci-walkthrough.env && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET
$ curl -fsSL --create-dirs -o .github/workflows/ci.yml https://raw.githubusercontent.com/ericclemmons/effect-ci/main/examples/github-actions-bridge/.github/workflows/ci.yml
$ git add .github && git commit -m "ci: Effect CI is the check"
$ git push origin main
```

That push is on main, so its run asks to ship. Answer from the link in the job's log.

Require the check on `main` ([step 4 of the example](../github-actions-bridge#set-up); a private
repository needs a paid GitHub plan for it). Then change something on a branch and open
a pull request. Its `effect-ci` check is the host's run:

<!-- GAP: real output from the proof in effect-ci-github-baseline. -->

```console frame="terminal"
$ git switch -c readme
$ echo "Checked by Effect CI, merged on GitHub." >> README.md
$ git commit -am "docs: Say who checks"
$ git push -u origin readme
$ gh pr create --fill
$ gh pr checks
…
```

Merge it on GitHub. Main's push reuses the pull request's pass, and only main asks to ship:

<!-- GAP: main's job log and its `ci profile` timeline. -->

```console frame="terminal"
$ gh pr merge --squash
$ git switch main && git pull origin main
$ ci profile $(git rev-parse HEAD)
…
```

## 12. Clean up

One command. It lists what goes, then asks twice: the host, then the site its runs deployed.

```console frame="terminal"
$ ci teardown
These projects lose their host:
  walkthrough
Host effect-ci-walkthrough would remove:
  delete Access
  …
  forget ZeroTrustOrganization

Kept: Artifacts repositories (your pushed code) in namespace effect-ci-walkthrough. To delete them too:
  …

Live sites host effect-ci-walkthrough deployed (asked separately, kept unless you say so):
  walkthrough
  Databases, KV namespaces and R2 buckets they use aren't touched either way.
Delete host effect-ci-walkthrough? [y/N] y
Delete this live site too (walkthrough)? [y/N] y
Removed git credential.https://effect-ci-walkthrough.<you>.workers.dev.helper
Removed Git remote cloudflare
Removed host effect-ci-walkthrough:
  …

Deleted the live sites host effect-ci-walkthrough deployed:
  walkthrough
```

Only a site the host deployed itself, and deployed last, is offered. The code you pushed stays in
your account ([what stays](../../apps/effect-ci/SELF-HOST.md#remove-the-host)).

Did the optional GitHub part? Undo it there too:

```sh
gh secret delete CF_ACCESS_CLIENT_ID && gh secret delete CF_ACCESS_CLIENT_SECRET
gh variable delete EFFECT_CI_REMOTE_URL
gh api repos/{owner}/{repo}/rulesets --jq '.[] | select(.name == "Effect CI") | .id' | xargs -I % gh api -X DELETE repos/{owner}/{repo}/rulesets/%
```

Using another Effect CI host too? `ci login <its address>` makes it the default again.

## Next

- [Undo a deploy when a later check fails](../rollback-compensation)
- [All examples](../README.md)
