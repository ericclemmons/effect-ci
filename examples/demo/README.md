# Walkthrough

Terminal output is excerpted; hosted examples are illustrative. `<…>` values vary.

- [ ] Build a React app and Worker API.
- [ ] Inspect, run, and cache the build with no configuration; run it on Cloudflare.
- [ ] Write `ci.ts`; skip Markdown-only changes and unchanged output.
- [ ] Deploy from `main` after you approve it; notify Slack and gate publication.
- [ ] Lint while you build; publish only from `main`.

## How a run works

An event starts every run. A push, pull request or manual dispatch reaches the
host, which runs your workflow with that event. The workflow asks for
capabilities with `yield*`, such as `CI.Source`, `CI.Approval` and
`CI.WorkflowEvent`, and the host provides them. Your machine, GitHub Actions and
a Cloudflare host each provide their own versions, so the same `ci.ts` runs on all
three.

```mermaid
flowchart TD
  event["Event<br/>push · pull_request · workflow_dispatch"] --> workflow["CI.workflow in ci.ts"]
  workflow --> actions["Actions<br/>checkout → install → lint + build → publish"]
  host["Host: your machine, GitHub Actions or Cloudflare<br/>provides CI.Source, CI.Approval, CI.WorkflowEvent, caches"] -. yield* .-> actions
  actions --> result["Check, receipt and exit code"]
```

The steps below provide each capability locally first: `EFFECT_CI_APPROVAL`
answers `CI.Approval`, `EFFECT_CI_EVENT` and `GITHUB_REF` describe the event, and
the [source providers recipe](../source-providers) swaps `CI.Source`.

## 1. Make the CLI available

Prerequisites: Git, Node 24.11+ or 26+, pnpm, Vite+ 1.9+, `gh`, `cf`, and
`beautiful-mermaid` (`pnpm add -g beautiful-mermaid-cli`).

1. Install the CLI from npm:

   ```sh
   pnpm add -g --config.minimumReleaseAgeExclude=effect-ci effect-ci@latest
   gh auth login
   ```

   pnpm installs releases at least a day old, even for `@latest`. The flag,
   placed before the package, exempts `effect-ci`, which publishes often; without
   it you get the newest release from a day ago.

   Inside a project that installs its own `effect-ci` (step 2 adds it), the global
   CLI runs that project's copy instead, so the version the project pins is the one
   that runs. `effect-ci --version -v` says which one runs; `--no-local` keeps the
   global CLI. `effect-ci setup` always runs the CLI you invoked.

2. Confirm the CLI is on your path:

   ```console frame="terminal"
   $ effect-ci --help
   Effect CI: …
   ```

- [ ] The CLI is available in this shell.

## 2. Create the app

> [!TIP]
> In a hurry? Start from the finished app instead of following the steps below, then
> continue at [step 3](#3-inspect-before-running):
>
> ```sh
> pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare walkthrough
> cd walkthrough
> pnpm install
> git init --initial-branch=main
> git add .
> git commit -m "feat: Create the app"
> ```
>
> See [the template](../vite-react-cloudflare/README.md) for what it contains.

1. Create a React app with the Vite+ starter and commit it:

   ```sh
   vp create vite:application --directory walkthrough --git --no-hooks --no-interactive -- --template react-ts
   cd walkthrough
   git add .
   git commit -m "feat: Create the app"
   ```

   `--no-hooks` skips the starter's pre-commit hook; Effect CI runs lint for
   you in step 13.

2. Add `cf`, the Cloudflare Vite plugin, TypeScript 7.1 and the Effect CI SDK:

   ```sh
   pnpm config set --location=project --json minimumReleaseAgeExclude '["effect-ci"]'
   pnpm add -D --allow-build=workerd cf @cloudflare/vite-plugin@rc typescript@rc effect-ci@latest
   ```

   `effect-ci` is the SDK your `.cloudflare/ci/ci.ts` imports from step 9; as a
   dev dependency now, lint and type-checking pass whenever you add that file.
   It publishes often, so the first command exempts it from pnpm's minimum
   release age in `pnpm-workspace.yaml`; otherwise pnpm can install an older
   release, or reject the lockfile on a fresh install.
   `--allow-build=workerd` lets pnpm run the Workers runtime's install script.
   On macOS, Vite+ cannot see what TypeScript 7.0's `tsc` reads
   ([vite-task#587](https://github.com/voidzero-dev/vite-task/issues/587)), so
   Effect CI would run the build uncached. TypeScript 7.1 fixes this; until it is
   stable, use the release candidate.

3. Add the Worker API and describe it in `cloudflare.config.ts`:

   [`worker/index.ts`](./tutorial/worker.index.ts "source")

   [`cloudflare.config.ts`](./tutorial/cloudflare.config.ts "source")

4. Type-check the Worker in its own scope, without the DOM:

   [`tsconfig.worker.json`](./tutorial/tsconfig.worker.json "source")

   [`tsconfig.json`](./tutorial/tsconfig.diff "source")

   [`tsconfig.node.json`](./tutorial/tsconfig.node.diff "source")

5. Add the Cloudflare plugin inside `lazyPlugins`:

   [`vite.config.ts`](./tutorial/vite.diff "source")

   > [!IMPORTANT]
   > Adding Effect CI to an existing Cloudflare Vite app? Wrap its plugins in
   > `lazyPlugins(() => [...])`. `vp lint`, `vp fmt` and `vp check` load
   > `vite.config.ts` for their settings and skip plugins inside `lazyPlugins`.
   > Outside it, the Cloudflare plugin deletes `.cloudflare/output` whenever lint
   > runs, so lint running beside the build loses the build's output.

6. Call the API from React:

   [`src/App.tsx`](./tutorial/app.diff "source")

7. Ignore generated output and local publication state:

   [`.gitignore`](./tutorial/ignore.diff "source")

8. Start the app:

   ```sh
   vp dev
   ```

   Open the printed URL. Click **Name from API is unknown**. The button shows
   `Cloudflare`, from `/api/`:

   ```json
   { "name": "Cloudflare" }
   ```

9. Stop the server with Ctrl-C. Lint, then commit:

   ```console frame="terminal"
   $ vp lint
   …
   Found 0 warnings and 0 errors.

   $ git add .
   $ git commit -m "feat: Add the Worker API"
   ```

- [ ] React reaches the Worker API.
- [ ] `cloudflare.config.ts` declares the Worker entrypoint and SPA assets; there is no Wrangler configuration.
- [ ] The app lints clean.

## 3. Inspect before running

1. Inspect the build without executing it:

   ```console frame="terminal"
   $ effect-ci list
   Workflow: walkthrough
   Run commands:
     effect-ci run build
     …

   $ effect-ci plan build
   CI plan: walkthrough/build
   Environment: development
   …
   ○ checkout
   …
   ○ install depends on checkout
   …
   ○ build depends on install
   …

   $ effect-ci plan build --format=mermaid | beautiful-mermaid ascii
   ┌──────────┐     ┌─────────┐     ┌───────┐
   │          │     │         │     │       │
   │ checkout ├────►│ install ├────►│ build │
   │          │     │         │     │       │
   └──────────┘     └─────────┘     └───────┘
   ```

2. Preview the agent interface:

   ```console frame="terminal"
   $ AI_AGENT=demo effect-ci list
   {
     "schemaVersion": 1,
     "ok": true,
     "command": "list",
     "workflow": "walkthrough",
     …
   }
   ```

- [ ] Human and agent can inspect the same goals without running a build.

## 4. Run the build

1. Build locally before adding a workflow:

   ```console frame="terminal"
   $ effect-ci run build
   $ tsc -b
   …
   $ vp build
   …
   CI execution summary: walkthrough/build
   Environment: development
   …
   ✓ checkout

   ✓ install depends on checkout

   ✓ build depends on install
   ```

- [ ] The app builds locally without an authored CI workflow.

## 5. Cache the build

There is nothing to configure. In this Vite+ app, Effect CI runs every package
script with `vp run --cache`. Vite+ records the files each command reads and
writes, then replays the run while those files are unchanged. A project without
Vite+ caches the same way with `effect-ci-trace`, which Effect CI bundles; run
with `-v` to see its `cache hit` and `cache miss` lines.

1. Run twice to prove unchanged inputs reuse the build:

   ```console frame="terminal"
   $ effect-ci run build
   …

   $ effect-ci run build
   $ tsc -b ◉ cache hit, replaying
   $ vp build ◉ cache hit, replaying
   …
   ✓ build depends on install
   ```

2. Change the API response:

   [`worker/index.ts`](./tutorial/worker.diff "source")

3. Run again to prove source edits invalidate the cache:

   ```console frame="terminal"
   $ effect-ci run build -v
   [build] vite+ build step 1 changes:
   [build]   ± worker/index.ts
   …
   $ tsc -b ○ cache miss: 'worker/index.ts' modified, executing
   $ vp build ○ cache miss: 'worker/index.ts' modified, executing
   …
   ```

4. Delete the output and run once more. The hit restores it:

   ```console frame="terminal"
   $ rm -rf .cloudflare/output
   $ effect-ci run build
   $ vp build ◉ cache hit, replaying
   …
   ```

- [ ] Unchanged inputs reuse the build; source edits invalidate its cache.
- [ ] No input or output lists were written.

Cached scripts run with a clean environment: common variables such as `PATH`,
`HOME`, `CI` and `*_TOKEN` pass through. To opt a script out, define it as a Vite+ task with `cache: false` in `vite.config.ts`, or pass `--force`.

A cached command that starts another traced command, such as `effect-ci` or a
cached `vp run` inside its script, runs that inner command uncached: one trace
can't run inside another. `-v` prints `cache skipped: already inside a traced command`.

## 6. Create a GitHub repository

1. Commit and push:

   ```sh
   git branch -M main
   git add .
   git commit -m "feat: Cache the build"
   gh repo create walkthrough --private --source=. --remote=origin --push
   ```

2. Confirm the repository and pushed commit:

   ```console frame="terminal"
   $ git remote get-url origin
   <repository-url>

   $ git rev-parse HEAD
   <commit>

   $ git ls-remote origin refs/heads/main
   <commit>  refs/heads/main
   ```

- [ ] The app's commit is on GitHub.

<a id="6-run-on-a-host"></a>

## 7. Run on your own host

Prerequisite: [your own host](../../apps/effect-ci/SELF-HOST.md). With a
Cloudflare account on the Workers Paid plan, deploy one from npm:

```sh
cf auth login
pnpx --config.minimumReleaseAgeExclude=effect-ci --config.dlx-cache-max-age=0 \
  --allow-build=workerd effect-ci@latest setup
```

Setup deploys the release of the CLI that runs it. `pnpx` reuses a copy pnpm
cached up to a day ago, even for `@latest`; `--config.dlx-cache-max-age=0`
fetches the newest release, and `--config.minimumReleaseAgeExclude=effect-ci`
allows one under a day old. `--allow-build=workerd` lets pnpm run the Workers
runtime's install script instead of stopping to ask. Setup uses your `cf` login and allows its email to
sign in (`--email` allows others). Rerun the same command to update the host.
Setup prints the host's URL. To remove the host, see
[Remove the host](../../apps/effect-ci/SELF-HOST.md#remove-the-host).

1. Sign in once, then push the committed app:

   ```sh
   effect-ci login https://effect-ci.<subdomain>.workers.dev
   ```

   ```console frame="terminal"
   $ effect-ci push
   Created Artifacts repository effect-ci/walkthrough
   Added Git remote cloudflare → https://<account>.artifacts.cloudflare.net/git/effect-ci/walkthrough.git
   Waiting for the run of <commit> on https://effect-ci.<subdomain>.workers.dev/…
   Remote Workflow artifacts-walkthrough-<commit>
   …
   ✓ Workflow completed
   ```

2. Commit a change and push again to check cache reuse:

   ```console frame="terminal"
   $ git commit --allow-empty -m "chore: Run again"
   $ effect-ci push
   Remote Workflow artifacts-walkthrough-<next-commit>
   …
   $ vp build ◉ cache hit, replaying
   …
   ✓ Workflow completed
   ```

   A cold host can report a cache miss. Pushing the same commit again does not
   start a second run.

3. Edit the API response without committing. Bypass remote execution:

   ```console frame="terminal"
   $ effect-ci run build --local
   …
   CI execution summary: walkthrough/build
   Environment: development
   …
   ✓ build depends on install
   ```

- [ ] The pushed commit runs on your host and streams back.
- [ ] Uncommitted edits build locally with `--local`.

## 8. Open a PR with checks

GitHub checks need the [demo host](../../apps/effect-ci/DEMO-HOST.md): its GitHub
App installed on `walkthrough`, and your account allowed by its Access policy.

1. Enroll the repository for GitHub OIDC with that host:

   ```sh
   export EFFECT_CI_REMOTE_URL=https://<demo-host>.workers.dev
   effect-ci login "$EFFECT_CI_REMOTE_URL"
   ```

   ```console frame="terminal"
   $ effect-ci oidc --service "$EFFECT_CI_REMOTE_URL"
   OIDC enabled for <owner>/walkthrough. …
   ```

   ```sh
   git add .cloudflare/ci/oidc.json
   git commit -m "ci: Enroll hosted execution"
   git push
   ```

2. Create `.github/workflows/checks.yml`:

   [`.github/workflows/checks.yml`](./tutorial/checks.example.yml "source")

3. Open the PR:

   ```sh
   git switch -c feat/github-checks
   git add .github/workflows/checks.yml
   git commit -m "ci: Run the build on Cloudflare"
   git push -u origin feat/github-checks
   gh pr create --title "ci: Run the build on Cloudflare"
   ```

4. After the check finishes, inspect its result:

   ```console frame="terminal"
   $ gh pr checks
   …
   ✓  build  <duration>  <run-url>
   ```

- [ ] The PR's pushed commit has a passing remote build check.

This job uses push events; fork PR events are not enrolled.

## 9. Own the workflow

1. Confirm the SDK, which ships in the same `effect-ci` package as the CLI, is
   the dev dependency you added in step 2:

   ```console frame="terminal"
   $ node -p "require.resolve('effect-ci')"
   <walkthrough>/node_modules/.pnpm/effect-ci@<version>…/node_modules/effect-ci/dist/index.js
   ```

2. Add a Node TypeScript scope for the workflow:

   [`.cloudflare/ci/tsconfig.json`](./tutorial/ci.tsconfig.json "source")

3. Replace the discovery marker:

   [`.cloudflare/ci/ci.ts`](./tutorial/ci.exec.ts "source")

   An authored workflow runs exactly the commands you write. `pnpm exec` puts
   the project's `tsc` and `vp` on `PATH`. In a Vite+ project, Effect CI caches
   package scripts, not other commands, so this build runs every time; the next
   step runs it as your `build` script to cache it again. The install opts out
   with `{ cache: false }`, as deploys should.

4. Inspect your graph, then run its default goal:

   ```console frame="terminal"
   $ effect-ci plan
   CI plan: walkthrough
   …
   ○ build depends on install
   …

   $ effect-ci run --local
   …
   CI execution summary: walkthrough
   …
   ✓ build depends on install
   ```

- [ ] `ci.ts` owns the default build goal.

### Run your build script

1. Apply:

   [`.cloudflare/ci/ci.ts`](./tutorial/sdk.diff "source")

2. Inspect the plan, then run the same build:

   ```console frame="terminal"
   $ effect-ci plan
   …
   ○ install depends on checkout
     $ pnpm install --frozen-lockfile
   …
   ○ build depends on install
     $ pnpm build
   …

   $ effect-ci run --local
   …
   ✓ build depends on install
   ```

   With Vite+, `workspace.exec("pnpm build")` runs the package.json script as a
   cached Vite+ script, so a second run replays `tsc -b` and `vp build` from the
   cache.

- [ ] The build runs your package script and stays cached.

### Skip Markdown-only changes

1. Apply:

   [`.cloudflare/ci/ci.ts`](./tutorial/docs.diff "source")

   [`.github/workflows/checks.yml`](./tutorial/checks.diff "source")

   Skipped step 8? Skip the `checks.yml` change, too.

2. Commit the workflow upgrade first:

   ```sh
   git add .
   git commit -m "ci: Skip Markdown-only changes"
   ```

3. Edit only `README.md`, commit, and compare with the previous commit:

   ```sh
   git add README.md
   git commit -m "docs: Update the readme"
   ```

   ```console frame="terminal"
   $ EFFECT_CI_BASE_REVISION=HEAD~1 effect-ci run --local
   CI execution summary: walkthrough
   Environment: development

   $ echo $?
   0
   ```

4. Push the Markdown-only commit:

   ```sh
   git push
   ```

5. Open GitHub Actions. Confirm this commit has no **Effect CI** run.

- [ ] A Markdown-only commit succeeds with zero local actions and no remote dispatch.

Unknown source comparisons run CI.

## 10. Skip unchanged build output

This lesson publishes to a local directory. The shared Cloudflare host has no
successful-deployment baseline adapter yet.

1. Apply:

   [`.cloudflare/ci/ci.ts`](./tutorial/output.diff "source")

2. Run twice to prove identical build output skips publication:

   ```console frame="terminal"
   $ effect-ci run --local
   …
   ✓ build depends on install
   …
   ✓ publish local site depends on build

   $ shasum .effect-ci/deployed-site/current.json
   <receipt-hash>  .effect-ci/deployed-site/current.json

   $ effect-ci run --local
   …
   CI execution summary: walkthrough
   Environment: development
   …
   ✓ checkout

   ✓ install depends on checkout

   ✓ build depends on install

   $ shasum .effect-ci/deployed-site/current.json
   <receipt-hash>  .effect-ci/deployed-site/current.json
   ```

3. Change the API response again. Confirm new output publishes:

   ```console frame="terminal"
   $ effect-ci run --local
   …
   ✓ publish local site depends on build

   $ shasum .effect-ci/deployed-site/current.json
   <new-receipt-hash>  .effect-ci/deployed-site/current.json
   ```

- [ ] Identical output preserves the receipt; changed output publishes once.

## 11. Deploy with temporary credentials

Pick the path that matches where your CI runs: your own host from step 7, or
GitHub Actions.

### On your own host

Prerequisite: your host has
[deploy credentials](../../apps/effect-ci/SELF-HOST.md#deploy-from-main-with-short-lived-credentials)
on. Authorize the token profile once, then rerun setup with
`--deploy-credentials`, and keep passing it on later deployments:

```sh
cf auth create effect-ci-tokens --scopes user-api-tokens.write user:read account:read
pnpx --config.minimumReleaseAgeExclude=effect-ci --config.dlx-cache-max-age=0 \
  --allow-build=workerd effect-ci@latest setup --deploy-credentials
```

1. Add a deploy step to `.cloudflare/ci/ci.ts` that only runs for pushes to `main`.
   It asks you to approve, then runs `cf deploy` with the token the host grants
   to that run. It uses `lint`
   from [step 13](#13-lint-while-you-build) and `CI.when` from
   [step 14](#14-publish-only-from-main); if your `ci.ts` already has the local
   publication's `deploy`, replace it, and delete the `effect-ci/directory-deployment`
   import, `site` and `local` with it, or `vp lint --deny-warnings` fails on the
   unused import. `cf deploy` deploys the Worker that `cloudflare.config.ts` names:

   ```ts
   const deploy = CI.action("deploy", function* () {
     const workspace = yield* build();
     return function* () {
       const approval = yield* CI.Approval;
       yield* approval.request({
         title: "Deploy the walkthrough?",
         summary: "Lint and build passed on main.",
       });
       yield* CI.secret("CLOUDFLARE_API_TOKEN");
       return yield* workspace.exec("pnpm exec cf deploy", { cache: false });
     };
   });

   export default CI.workflow("walkthrough", function* () {
     yield* lint();
     return yield* CI.when(
       CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
       deploy(),
     );
   });
   ```

2. Push a feature branch. Lint and build run; nothing deploys:

   ```console frame="terminal"
   $ git switch -c feat/deploy && git commit -am "ci: Deploy main"
   $ effect-ci push
   …
   ✓ build depends on install
   ✓ lint depends on install
   – deploy depends on build after lint
     if: event in [push] and ref in [refs/heads/main]
   ```

3. Merge to `main` and push. Lint and build run, then the run pauses for you.
   `effect-ci push` shows the request and asks; answer `y`:

   ```console frame="terminal"
   $ git switch main && git merge --no-ff feat/deploy
   $ effect-ci push
   …
   ✓ build depends on install
   ✓ lint depends on install

   ⏸ Approval requested: Deploy the walkthrough?
     Lint and build passed on main.
     Approve: POST https://effect-ci.<subdomain>.workers.dev/runs/<run>/approvals/<request> {"decision":"approved"}
     Run: <dashboard-url>
   Deploy the walkthrough? [approve=y / reject=n / leave waiting=Enter] y
     Approved.
   …
   ✓ deploy depends on build, lint
   …
   https://walkthrough.<subdomain>.workers.dev
   ```

   Merge with a new commit (`--no-ff`). Each commit runs once per host, so
   pushing the feature branch's own commit to `main` does not start a second run.

   While it waits, the host snapshots the workspace and releases its container;
   approval restores the snapshot and continues, so nothing rebuilds from
   scratch. Press Enter to leave it waiting and answer later with the printed
   `POST` from any signed-in client, or open the **Run** link. Unanswered, the
   run times out like any other. Answer `n` and the run fails with
   `CI_APPROVAL_REJECTED`; nothing deploys.

   Running the same workflow with `--local`, the terminal asks the same
   question; Enter rejects, since a local run cannot wait. Without a terminal,
   approve the step ahead of time with `EFFECT_CI_APPROVAL_DEPLOY=true`
   (`EFFECT_CI_APPROVAL=approved` approves every step).

4. Open the deployed URL. Click **Name from API**.

- [ ] A feature-branch push builds and lints but does not deploy.
- [ ] A push to `main` waits for your approval, then deploys; the host revokes
      the run's token when the run ends.

Steps 12–14 build on the local publication from step 10. Restore that `ci.ts`
before continuing (`HEAD^` is `main` before the merge):

```sh
git checkout HEAD^ -- .cloudflare/ci/ci.ts
```

### On GitHub Actions

Prerequisite: this host permits deployment to your intended Cloudflare account.
This job deploys independently of the local publication lesson.

1. Add the manual deployment workflow:

   [`.github/workflows/deploy.yml`](./tutorial/deploy.diff "source")

2. Commit, push, and merge the PR. Once `deploy.yml` reaches `main`, run:

   ```sh
   gh workflow run deploy.yml --ref main
   ```

3. After the job finishes, inspect its authentication and cleanup logs:

   ```console frame="terminal"
   $ gh run view --log
   …
   Temporary Cloudflare credentials are available to subsequent steps.
   …
   Temporary Cloudflare token revoked.
   ```

4. Open the deployed URL from the job log. Click **Name from API**.

   ```json
   { "name": "<your-current-API-response>" }
   ```

- [ ] The deployed React app reaches its Worker API.
- [ ] The job uses a temporary token and revokes it on exit.

Token expiry covers interrupted cleanup.

## 12. Add Slack

### Notify the channel

1. Create a Slack incoming webhook. Store it in the repository:

   ```sh
   gh secret set SLACK_WEBHOOK_URL
   ```

2. Append this step to the deployment job:

   [`.github/workflows/deploy.yml`](./tutorial/slack.diff "source")

3. Commit and push. After merge, trigger another deployment:

   ```sh
   gh workflow run deploy.yml --ref main
   ```

4. Open Slack and check the message:

   ```text
   <owner>/walkthrough: success — <GitHub-run-link>
   ```

- [ ] The channel receives the deployment result and its run link.

### Require approval before publication

1. Add the gate to `ci.ts`:

   [`.cloudflare/ci/ci.ts`](./tutorial/approval.diff "source")

2. Change the API response so the build output differs. Reject, then approve locally:

   ```console frame="terminal"
   $ shasum .effect-ci/deployed-site/current.json
   <receipt-hash>  .effect-ci/deployed-site/current.json

   $ EFFECT_CI_APPROVAL=rejected effect-ci run --local
   …
   Error [CI_APPROVAL_REJECTED]: publish local site was rejected

   $ echo $?
   4

   $ shasum .effect-ci/deployed-site/current.json
   <receipt-hash>  .effect-ci/deployed-site/current.json

   $ EFFECT_CI_APPROVAL=approved effect-ci run --local
   …
   ✓ publish local site depends on build

   $ shasum .effect-ci/deployed-site/current.json
   <new-receipt-hash>  .effect-ci/deployed-site/current.json
   ```

- [ ] Rejection blocks publication; approval publishes the changed output.
- [ ] The baseline advances only after publication succeeds.

On your own host the same gate waits for you instead: `effect-ci push` prompts,
as in [step 11](#on-your-own-host). Approving from Slack buttons needs an
authorized reviewer list and verified callbacks, which the host does not have
yet; the webhook above only sends notifications. A local run in a terminal
asks too; `EFFECT_CI_APPROVAL_<STEP>` answers one step ahead of time, for
example `EFFECT_CI_APPROVAL_PUBLISH_LOCAL_SITE=approved`.

## 13. Lint while you build

1. Add a lint check and run it beside the build:

   [`.cloudflare/ci/ci.ts`](./tutorial/parallel.diff "source")

2. Inspect the graph. Lint and build both wait only for install, so they run
   together. Publication waits for build, and the workflow reaches it only after
   lint passes:

   ```console frame="terminal"
   $ effect-ci plan
   …
   ○ install depends on checkout
   ○ build depends on install
   ○ lint depends on install
   ○ publish local site depends on build
   ```

3. Change the API response, then run. Both commands start together:

   ```console frame="terminal"
   $ EFFECT_CI_APPROVAL=approved effect-ci run --local
   …
   Found 0 warnings and 0 errors.
   …
   ✓ build depends on install

   ✓ lint depends on install

   ✓ publish local site depends on build
   ```

4. Leave a `debugger` statement in the Worker, change the API response again
   and run:

   ```ts title="worker/index.ts" ins={3}
   export default {
     fetch(request: Request) {
       debugger;
       const url = new URL(request.url);
   ```

   ```console frame="terminal"
   $ EFFECT_CI_APPROVAL=approved effect-ci run --local
   …
     ! eslint(no-debugger): `debugger` statement is not allowed
      ,-[worker/index.ts:3:5]
   …
   Found 1 warning and 0 errors.
   …
   Error [CI_COMMAND_FAILED]: Command failed (1): pnpm exec vp lint --deny-warnings

   $ echo $?
   1
   ```

   `--deny-warnings` makes CI fail on warnings, too. Remove the `debugger`
   statement before continuing.

- [ ] Lint and build run at the same time; install runs once.
- [ ] A lint failure blocks publication.

`lint` is a `CI.check`. A trusted host can skip a check that already passed for the
same commit; see [reuse verified checks](../verification-evidence).

## 14. Publish only from main

The event that started the run is available to the workflow. `CI.when` records the
condition in the plan, so you can see it before anything runs. For a runtime-only
decision, read the event directly with `yield* CI.WorkflowEvent`.

1. Publish only for pushes to `main`:

   [`.cloudflare/ci/ci.ts`](./tutorial/event.diff "source")

2. Inspect the condition:

   ```console frame="terminal"
   $ effect-ci plan
   …
   ○ publish local site depends on build, lint
     if: event in [push] and ref in [refs/heads/main]
     approval: Publish the walkthrough?
   ```

3. Change the API response. Simulate a push to a feature branch, then to `main`:

   ```console frame="terminal"
   $ EFFECT_CI_EVENT=push GITHUB_REF=refs/heads/feat/github-checks EFFECT_CI_APPROVAL=approved effect-ci run --local
   …
   ✓ lint depends on install

   – publish local site depends on build, lint
     if: event in [push] and ref in [refs/heads/main]

   $ shasum .effect-ci/deployed-site/current.json
   <receipt-hash>  .effect-ci/deployed-site/current.json

   $ EFFECT_CI_EVENT=push GITHUB_REF=refs/heads/main EFFECT_CI_APPROVAL=approved effect-ci run --local
   …
   ✓ publish local site depends on build, lint

   $ shasum .effect-ci/deployed-site/current.json
   <new-receipt-hash>  .effect-ci/deployed-site/current.json
   ```

- [ ] A feature-branch push builds and lints but does not publish.
- [ ] A push to `main` publishes.

On GitHub Actions, the runner sets `GITHUB_EVENT_NAME` and `GITHUB_REF`, so no
variables are needed. Local runs without them skip publication.
