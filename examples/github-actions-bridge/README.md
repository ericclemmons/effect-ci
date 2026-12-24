# Keep GitHub: Effect CI as the check

Your code, pull requests, merge button and other Actions stay on GitHub.
One job pushes each commit to your [Effect CI host](../../apps/effect-ci/SELF-HOST.md)
and passes or fails with its checks. No GitHub App, no webhook, nothing synced back.
No `.agents/ci.ts` needed either: your `package.json` scripts are the checks.

```yaml
- uses: actions/checkout@v7
  with: { fetch-depth: 0 }
- run: npx effect-ci push
  env:
    EFFECT_CI_REMOTE_URL: ${{ vars.EFFECT_CI_REMOTE_URL }}
    CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
    CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
```

[Full workflow](./.github/workflows/ci.yml "source")

| | Pull request | After the merge (push to `main`) |
| --- | --- | --- |
| Host branch | `gh/pr-<number>` (GitHub's merge commit) | `main` |
| Checks | run | reused: same files, no Container |
| Deploy | never | once, here |

Inside GitHub Actions, `effect-ci push` reads which event it runs for. A pull
request is pushed as `gh/pr-<number>` and replaces the host's copy, since each
update is a new merge commit. Only the number is read: the branch name is the
author's choice and never reaches Git. A push to `main` goes to the host's
protected `main`, never replaced.

## Set up

1. [Deploy a host](../../apps/effect-ci/SELF-HOST.md) (`ci setup`). It writes its
   Access service token to `~/.config/effect-ci/<worker>.env`.
2. Give the repository the host's address and that token (secrets through stdin):

   ```sh
   gh variable set EFFECT_CI_REMOTE_URL --body https://<worker>.<subdomain>.workers.dev
   (. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID
   (. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET
   ```

3. Copy [`ci.yml`](./.github/workflows/ci.yml) to `.github/workflows/`.
4. Require the check on `main`, up to date before merging (GitHub Free: public repositories only):

   ```sh
   gh api repos/{owner}/{repo}/rulesets --input - <<'EOF'
   {"name": "Effect CI", "target": "branch", "enforcement": "active",
    "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
    "rules": [{"type": "required_status_checks", "parameters": {
      "strict_required_status_checks_policy": true,
      "required_status_checks": [{"context": "effect-ci"}]}}]}
   EOF
   ```

"Up to date" means the checked files are the ones that merge. If main moved, GitHub
asks for an update first, and the job checks that.

## A pull request

A change that breaks the build fails the job, so the pull request shows red:

```console
$ npx effect-ci push
remote: effect-ci: gh/pr-64 cde23a8: run https://<host>/runs/artifacts-effect-ci-github-cde23a8…
remote: effect-ci: × test: failed (exit 1), app/index.js changed
remote: effect-ci: × lint: failed (exit 1), app/index.js changed
remote: effect-ci: × build: failed (exit 1), app/index.js changed
remote: effect-ci: ✗ gh/pr-64 cde23a8: checks failed: test, lint, build
remote: effect-ci:   test: <its first error>
remote: effect-ci:   lint: <its first error>
remote: effect-ci:   build: <its first error>
Error [CI_WORKFLOW_FAILED]: ✗ gh/pr-64 cde23a8: checks failed: test, lint, build
  test: <its first error>
  lint: <its first error>
  build: <its first error>
```

and GitHub refuses the merge:

```console
$ gh pr merge 64
X Pull request #64 is not mergeable: the base branch policy prohibits the merge.
```

The fix passes:

```console
$ npx effect-ci push
remote: effect-ci: 3 Containers starting: test, lint, build
remote: effect-ci: ✓ lint: ran, it didn't pass before, dependencies ready
remote: effect-ci: ✓ build: ran, it didn't pass before, dependencies ready
remote: effect-ci: ✓ test: ran, it didn't pass before, dependencies ready
remote: effect-ci: ✓ gh/pr-64 6febf11: checks passed
✓ passed · push 2.0 s, then CI 18.2 s
```

## After the merge

GitHub's merge commit, or a squash, is a new commit with the files the pull request
checked. Main's push finds that pass and runs nothing again:

```console
$ npx effect-ci push
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 0cb9f53 on main (fcfe45a)
remote: effect-ci: ✓ 0cb9f53: already passed on gh/pr-64 (2.1 s)
remote: effect-ci: ✓ main → 0cb9f53 (0.7 s)
remote: effect-ci: ✓ 0cb9f53 on main: already passed in the queue (0.7 s)
✓ already passed on gh/pr-64 · push 3.9 s, then CI 4.2 s
```

These logs are from [effect-ci-github-baseline#64](https://github.com/ericclemmons/effect-ci-github-baseline/pull/64)
(effect-ci 0.1.309, `zero-config`, with the longer workflow from before `push` found the pull request itself).

Then main's run deploys, if your project has a deploy. A pull request's run never
can: deploy credentials go only to commits the host landed on `main`
([how](../../apps/effect-ci/SELF-HOST.md#deploy-from-main-with-short-lived-credentials)).

## Cost

The job holds one GitHub runner while the host runs, so GitHub bills those minutes
too (public repositories: free). A pass the host reuses ends in seconds.

## Why `effect-ci push` and not `git push`

A push to a branch goes through, and its checks run as a side effect; `effect-ci push`
is the command that fails when they fail, which is why the job uses it.

A plain `git push` to the host runs the same checks but **exits 0 when a check
on a branch fails**: Git reports the branch update as accepted. `effect-ci push`
reads the host's `✗` line and exits 1. It also signs in with the Access token and
names the pull request's branch, which a plain `git push` would need spelled out.

## Limits

- Pull requests from forks get no secrets, so this check can't run for them; push the branch yourself to check it.
- `fetch-depth: 0`: the host's repository needs history; a shallow tip is not pushed.
- Node.js 22.19 or newer: `ubuntu-latest` has it (Node.js 24 on Ubuntu 26.04, 22 on the 24.04 machines still under that name). On an older one, `effect-ci` says so in one line.
- Approvals: a run that asks for one waits; answer it from the link in the job log.
- A check that is granted a secret, or reads which commit or branch it is on, runs again on `main`.
