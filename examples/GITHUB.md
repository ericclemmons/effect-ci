# GitHub

The [walkthrough](./demo) creates a GitHub repository, enrolls OIDC, opens a PR
with a remote build check, and sends the result to Slack. For an existing project,
choose the integration you need:

| Problem | Use |
| --- | --- |
| Keep GitHub Actions; run the same authored workflow | [npm](./node-npm) or [pnpm](./node-pnpm), with comparison YAML beside the workflow. |
| Move execution to an enrolled Effect CI host | [GitHub CI on Cloudflare](./github-cloudflare-ci). The App receives events and reports checks. |
| Run checks on your host without the GitHub App | [GitHub Actions bridge](./github-actions-bridge): the job runs `effect-ci push` and fails when a check fails. |
| Keep deployment tools; remove a stored Cloudflare token | [cf OIDC](./oidc-cf) or [Wrangler OIDC](./oidc-wrangler). |
| Approve a safe diff | [Safe-change approval](./small-change). |

## Run the same checks on your host

`effect-ci run test build` always runs where you invoke it. To run a commit on
your host, push it:

```sh
effect-ci login https://your-ci-host
effect-ci doctor
effect-ci push
```

Local users need an authorized Access session. The host runs the pushed commit,
not uncommitted local edits. [Host setup](../apps/effect-ci/DEMO-HOST.md).

## Deployment credentials only

The walkthrough includes a complete GitHub Actions deployment example using the
authentication action and ordinary `cf deploy`. Enable the operator's deployment
scopes first. From your app, using the source clone path set in the walkthrough:

```sh
mkdir -p .github/workflows
pnpm add --save-dev cf@1.0.0-beta.12 @cloudflare/vite-plugin@2.0.0-beta.v.7
cp "$EFFECT_CI_SOURCE/examples/demo/tutorial/cloudflare.config.ts" cloudflare.config.ts
pnpm exec cf build
cp "$EFFECT_CI_SOURCE/examples/demo/tutorial/oidc.example.yml" .github/workflows/deploy.yml
```

[Deployment workflow](./demo/tutorial/oidc.example.yml "source")

Copying this file does not grant deployment permissions. The action discovers
the committed host from the root checkout, enrolls with GitHub OIDC, and revokes
the temporary token in its post hook, including after deployment failure.
