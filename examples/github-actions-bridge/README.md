# Keep GitHub: Effect CI as the check

Your code, pull requests, merge button and other Actions stay on GitHub.
One job pushes each commit to your [Effect CI host](../../apps/effect-ci/SELF-HOST.md)
and passes or fails with its checks. No GitHub App, no webhook, nothing synced back.

```yaml
- run: npm i -g effect-ci
- run: git checkout -B "gh/pr-${{ github.event.pull_request.number }}"   # main on a push to main
- run: ci push --format=text --force                                    # no --force on main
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
asks for an update first (or its merge queue makes one), and the job checks that.

## A pull request

<!-- GAP: the job log of a real pull request (proof in effect-ci-github-baseline). -->

```console
$ ci push --format=text --force
remote: effect-ci: gh/pr-1 <commit>: run https://<host>/runs/…
…
remote: effect-ci: ✓ gh/pr-1 <commit>: checks passed
```

A failing check fails the job, so the pull request shows red and can't merge.

## After the merge

GitHub's merge commit, or a squash, is a new commit with the files the pull request
checked. Main's push finds that pass and runs nothing again:

<!-- GAP: main's job log and `ci profile` timeline after the merge. -->

```console
$ ci push --format=text
remote: effect-ci: queued for main: first in line
…
```

Then main's run deploys, if your project has a deploy. A pull request's run never
can: deploy credentials go only to commits the host landed on `main`
([how](../../apps/effect-ci/SELF-HOST.md#deploy-from-main-with-short-lived-credentials)).

## Cost

The job holds one GitHub runner while the host runs, so GitHub bills those minutes
too (public repositories: free). A pass the host reuses ends in seconds.

## Why `ci push` and not `git push`

A plain `git push` to the host runs the same checks but **exits 0 when a check
fails**: Git reports the branch update as accepted. `ci push` reads the host's `✗`
line and exits 1. `--force`: every pull request update is a new merge commit, so the
job replaces the host's `gh/pr-<number>` instead of fast-forwarding it.

## Limits

- `fetch-depth: 0`: the host's repository needs history; a shallow tip is not pushed.
- Fork pull requests get no secrets: the job fails.
- Approvals: a run that asks for one waits; answer it from the link in the job log.
- A check that is granted a secret, or reads which commit or branch it is on, runs again on `main`.
