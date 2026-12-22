# Migrate from GitHub Actions

Keep your repository, pull requests and workflow triggers on GitHub. Replace the
job's steps with one push to your Effect CI host: the host runs the checks and
streams them into the job's log, and the job fails when a check fails.

## 1. Deploy a host

First install the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) and sign in:

```sh
npm install --global cf
cf auth login
```

```sh
npx -y effect-ci@latest setup
```

Setup deploys the host to your Cloudflare account and writes its Access service
token to `~/.config/effect-ci/<worker>.env`. It prints the commands for step 2
with that path filled in. [Self-hosting](../apps/effect-ci/SELF-HOST.md).

## 2. Give GitHub the host's URL and token

In your repository (secrets go through stdin, never the command line, and never
stay exported in your shell):

```sh
gh variable set EFFECT_CI_REMOTE_URL --body https://<worker>.<subdomain>.workers.dev
(. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID
(. ~/.config/effect-ci/<worker>.env && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET
```

## 3. Replace the job's steps

```yaml title=".github/workflows/ci.yml"
- uses: actions/checkout@v4
  with: { fetch-depth: 0, persist-credentials: false }
- run: git checkout -B "gh/pr-${{ github.event.pull_request.number }}"
- run: npx --yes effect-ci push --force --format=text
  env:
    EFFECT_CI_REMOTE_URL: ${{ vars.EFFECT_CI_REMOTE_URL }}
    CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
    CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
```

The [GitHub Actions bridge](./github-actions-bridge/README.md) has the full
workflow, what the job prints, and its limits. To get one GitHub check per
Effect CI check instead of one job, install the
[GitHub App](./github-cloudflare-ci/README.md).
