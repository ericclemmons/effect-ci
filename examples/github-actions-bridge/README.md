# Run your checks on Effect CI from GitHub Actions (no GitHub App)

Your code and pull requests stay on GitHub. Your workflow keeps its triggers.
Its one job pushes the commit to your [Effect CI host](../../apps/effect-ci/SELF-HOST.md),
which runs the checks and streams them back into the job's log. The job fails
when a check fails, so the pull request shows a red or green check. No GitHub
App, no webhook.

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0, persist-credentials: false }
- run: git checkout -B "gh/pr-${{ github.event.pull_request.number }}"
- run: npx --yes effect-ci push --force --format=text
  env:
    EFFECT_CI_REMOTE_URL: ${{ vars.EFFECT_CI_REMOTE_URL }}
    CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
    CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
```

[Full workflow](./.github/workflows/ci.yml "source")

## Set up

1. [Deploy a host](../../apps/effect-ci/SELF-HOST.md) (`ci setup`).
   Setup writes its Access service token to `~/.config/effect-ci/<worker>.env`
   and prints these commands with that path filled in.
2. In your repository, copy that file's values into GitHub (secrets go through
   stdin, never the command line):

   ```sh
   gh variable set EFFECT_CI_REMOTE_URL --body https://<worker>.<subdomain>.workers.dev
   (. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID
   (. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET
   ```

3. Copy [`ci.yml`](./.github/workflows/ci.yml) to `.github/workflows/`.

The host repository is named after the checkout directory, which on GitHub is
the repository's name.

## What the job prints

A passing pull request:

```console
$ npx --yes effect-ci push --format=text
remote: effect-ci: gh/pr-1 a962ea6: run https://<host>/runs/artifacts-my-app-a962ea6…
remote: effect-ci: > node test.mjs
remote: effect-ci: status.txt is green
remote: effect-ci: ✓ gh/pr-1 a962ea6: checks passed
 * [new branch]      HEAD -> gh/pr-1
```

A failing one exits 1:

```console
remote: effect-ci: status.txt says red, expected green
remote: effect-ci: ✗ gh/pr-2 1e0b3d1: checks failed
remote: effect-ci: gh/pr-2 is stored all the same: failed checks only stop main
 * [new branch]      HEAD -> gh/pr-2
Error [CI_WORKFLOW_FAILED]: ✗ gh/pr-2 1e0b3d1: checks failed
```

## Why `effect-ci push` and not `git push`

A plain `git push cloudflare HEAD:gh/pr-1` runs the same checks and streams the
same lines, but **exits 0 when a check fails**: the host moves a branch before
it runs it, so Git reports the ref update as accepted. Only the default branch
is gated (`! [remote rejected] main -> main (checks failed …)`). `effect-ci push`
reads the host's `✗` line and exits 1.

`--force`: each PR update is a new merge commit (and a rebase rewrites the
branch), so the job replaces the host's `gh/pr-<number>` instead of
fast-forwarding it. Without it, the second push of a PR is rejected
(`! [rejected] HEAD -> gh/pr-1 (fetch first)`). `main` is pushed without it.

A push to `main`:

```console
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking bb58993 on main (nothing yet)
remote: effect-ci: ✓ main bb58993: checks passed
remote: effect-ci: ✓ main → bb58993
 * [new branch]      HEAD -> main
```

## Branches

| GitHub event | Host branch | What the host does |
| --- | --- | --- |
| `pull_request` #N | `gh/pr-N` (GitHub's merge commit) | runs it; the job fails if a check fails |
| `push` to `main` | `main` | merge-queue gate: `main` moves only if it passed; [main-only deploy credentials](../../apps/effect-ci/SELF-HOST.md#deploy-from-main-with-short-lived-credentials) apply |

[Signed receipts](../../apps/effect-ci/SELF-HOST.md#the-host-reuses-its-own-passes)
bind the host repository, the check and the files its trace saw. They count
only for the commit they were made for. A check that passed on the pull request doesn't
run again on `main` when the files are the same and nothing it read changed since. A
zero-config project (scripts, no `.agents/ci.ts`) gets no receipts.

## Compared with the GitHub App

| | This workflow | [GitHub App](../github-cloudflare-ci) |
| --- | --- | --- |
| Install | 2 secrets, 1 variable, 1 file | App install + webhook |
| PR check | one (the job), red or green | one per Effect CI check |
| Logs | streamed into the job log, plus the host run link | host run page |
| Annotations | none | check annotations |
| A GitHub runner | holds a job for the whole run (minutes billed while waiting) | none |
| Fork PRs | no secrets: the job fails | runs |

## Limits

- `fetch-depth: 0`: the host's repository needs history; a shallow tip is not
  pushed.
- Approvals: a run that asks for one waits; answer it from the link the job log prints.
- effect-ci 0.1.95 and older refuse the service token inside GitHub Actions and
  ask for `id-token: write`. Until the fix ships, the workflow runs the CLI with
  `GITHUB_ACTIONS=false`; GitHub does not let `env:` override `GITHUB_*`.
