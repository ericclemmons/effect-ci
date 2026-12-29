# GitHub

The [walkthrough](./walkthrough) uses your host as the Git remote, with no GitHub. To
keep GitHub in the loop, choose the integration you need:

| Problem | Use |
| --- | --- |
| Keep GitHub Actions; run the same authored workflow | [npm](./node-npm) or [pnpm](./node-pnpm), with comparison YAML beside the workflow. |
| Run checks on Cloudflare from your own GitHub App | [GitHub CI on Cloudflare](./github-cloudflare-ci). The App receives events and reports checks. |
| Run checks on your host without the GitHub App | [GitHub Actions bridge](./github-actions-bridge): the job runs `effect-ci push` and fails when a check fails. |
| Keep deployment tools; remove a stored Cloudflare token | [cf OIDC](./oidc-cf). |
| Approve a safe diff | [Safe-change approval](./small-change). |

## Run the same checks on your host

`effect-ci run test build` always runs where you invoke it. To run a commit on
your host, push it:

```sh
effect-ci login https://your-ci-host
effect-ci doctor
effect-ci push
```

`main` moves only when the checks pass. Any other branch is stored first and may fail:
`git push` still exits 0 then, and `effect-ci push` exits 1, which is why workflows use it.

Local users need an authorized Access session. The host runs the pushed commit,
not uncommitted local edits. [Host setup](../apps/effect-ci/SELF-HOST.md), or run `effect-ci setup`.

## Deployment credentials only

A complete GitHub Actions deployment example uses the authentication action and
ordinary `cf deploy`. First [deploy the credential service](../apps/github-actions-runner/OIDC.md)
for your repository, Worker and `.github/workflows/deploy.yml`. From your app,
with `EFFECT_CI_SOURCE` set to a clone of the effect-ci repository:

```sh
mkdir -p .github/workflows
pnpm add --save-dev cf@1.0.0-rc.7 @cloudflare/vite-plugin@2.0.0-rc.9
cp "$EFFECT_CI_SOURCE/examples/walkthrough/tutorial/cloudflare.config.ts" cloudflare.config.ts
pnpm exec cf build
cp "$EFFECT_CI_SOURCE/examples/walkthrough/tutorial/oidc.example.yml" .github/workflows/deploy.yml
```

[Deployment workflow](./walkthrough/tutorial/oidc.example.yml "source")

Copying this file does not grant deployment permissions. The service
issues a token only for the repository, branch, workflow and Worker you allowed. The action revokes
the temporary token in its post hook, including after deployment failure.
