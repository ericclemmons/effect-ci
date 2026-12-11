# Walkthrough

Take a React app with a Worker API from zero to a deploy you approve from the
terminal. Steps 1–3 run on your machine with no accounts. Output is trimmed;
`<…>` values vary.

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

Agents get the same answer as JSON: `AI_AGENT=1 pnpm effect-ci list`.

> GitHub Actions: you find out what a workflow does by pushing it and reading the log.

## 3. Run it twice

```console frame="terminal"
$ pnpm effect-ci run build        # 3.7s
$ tsc -b
$ vp build
✓ built in 184ms
✓ checkout
✓ install depends on checkout
✓ build depends on install

$ pnpm effect-ci run build        # 1.0s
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

> GitHub Actions: a fresh VM, `actions/cache` keys you write by hand, and every
> step runs again. See the [side-by-side replay](../../apps/docs/ABOUT.md) on the homepage.

## 4. Run it on your Cloudflare

Needs a Cloudflare account on the Workers Paid plan. One command deploys your
own host, behind Cloudflare Access ([self-hosting](../../apps/effect-ci/SELF-HOST.md)):

```sh
pnpm exec cf auth login
pnpm effect-ci setup --deploy-credentials
pnpm effect-ci login https://effect-ci.<subdomain>.workers.dev
```

Setup deploys the host from the `effect-ci` that step 1 installed, so the host
and your CLI run the same release.

`--deploy-credentials` lets the host hand each run a short-lived Cloudflare token
(step 5 deploys with it). It needs a one-time token profile:
`pnpm exec cf auth create effect-ci-tokens --scopes user-api-tokens.write user:read account:read`.

Push the commit. The run streams back to your terminal:

```console frame="terminal"
$ pnpm effect-ci push
Created Artifacts repository effect-ci/walkthrough
Waiting for the run of <commit> on https://effect-ci.<subdomain>.workers.dev/…
✓ build depends on install
✓ Workflow completed
```

No YAML, no runner, no GitHub. The same graph you ran in step 3.

## 5. Ship with a human in the loop

Create `.cloudflare/ci/ci.ts`. `CI.all` runs lint and build side by side; deploy
waits for both, then asks you. Actions you yield one after another run in order:

[`.cloudflare/ci/ci.ts`](./tutorial/ci.walkthrough.ts "source {24,26-30}")

See the new graph:

```console frame="terminal"
$ pnpm effect-ci plan
○ checkout
○ install depends on checkout
○ build depends on install
  $ pnpm build
○ lint depends on install
  $ pnpm lint --deny-warnings
○ deploy depends on build, lint
  approval: Ship it?
  secrets: CLOUDFLARE_API_TOKEN
  $ pnpm exec cf deploy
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

⏸ Approval requested: Ship it?
  Lint and build passed.
Ship it? [approve=y / reject=n or Enter] n
Error [CI_APPROVAL_REJECTED]: deploy was rejected
```

Without a terminal (an agent or CI), approve ahead of time with
`EFFECT_CI_APPROVAL_DEPLOY=true`, or `EFFECT_CI_APPROVAL=approved` for every step.

> GitHub Actions: approvals need an Environment with required reviewers, set up
> in repository settings, and you answer in the browser.

## 6. Edit it like a caveman

`ci.ts` is a TypeScript file. Change it and push again.

**Rename the question.** Change `title: "Ship it?"` to `title: "Ship it to Effect Days?"`,
commit, and `pnpm effect-ci push`. The prompt asks the new question.

**Break lint.** Add `debugger;` to the first line of `fetch` in `worker/index.ts`, then:

```console frame="terminal"
$ git commit -am "chore: Leave a debugger" && pnpm effect-ci push
worker/index.ts:3:5: warning eslint(no-debugger): `debugger` statement is not allowed
Error [CI_COMMAND_FAILED]: Command failed (1): pnpm lint --deny-warnings
```

`deploy` depends on `lint`, so there is no prompt and no deploy. Remove the
`debugger` and push again.

**Deploy only from `main`.** Wrap the deploy in a condition. The plan shows it before anything runs:

```ts title=".cloudflare/ci/ci.ts" ins={2-5}
export default CI.workflow("walkthrough", function* () {
  return yield* CI.when(
    CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
    deploy(),
  );
});
```

```console frame="terminal"
$ pnpm effect-ci plan
○ deploy depends on build, lint
  if: event in [push] and ref in [refs/heads/main]
  approval: Ship it?
```

## Effect CI vs GitHub Actions

|                | GitHub Actions                | Effect CI                                     |
| -------------- | ----------------------------- | --------------------------------------------- |
| Configuration  | YAML per workflow             | Your scripts, or one `ci.ts`                  |
| See the plan   | Push, then read the log       | `effect-ci plan`                              |
| Run it locally | No                            | `effect-ci run`                               |
| Caching        | `actions/cache` keys by hand  | Traced; nothing to configure                  |
| Approval       | Environment settings, browser | `approval.request(…)`, answer in the terminal |
| Credentials    | Long-lived repository secrets | A token per run, revoked when it ends         |

The [homepage](../../apps/docs/ABOUT.md) replays one real run of each, step by step, at real speed.

## Next

- [Deploy only changed build output](../deploy-changed-output)
- [Approve a deployment in GitHub](../hitl-deploy)
- [GitHub checks on pull requests](../GITHUB.md)
- [Reuse verified checks](../verification-evidence)
- [All examples](../README.md)
