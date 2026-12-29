# Deploy with cf without storing a Cloudflare token

Deploy a Worker with `cf deploy` from GitHub Actions, using a short-lived
Cloudflare credential from Effect CI. No Cloudflare or Access secret belongs in
GitHub.

The snippets on this page come from this example's files.

## Deploy the credential service

The [runner app](../../apps/github-actions-runner/OIDC.md) exchanges a job's signed
identity for a Cloudflare token. Its setup allows one repository, branch, workflow and
Worker, and saves the service's address as the GitHub variable `EFFECT_CI_OIDC_BROKER_URL`.
The Worker must exist already:

```sh
cd apps/github-actions-runner
pnpm run setup:oidc -- --repository OWNER/REPO --ref main --account ID --subdomain NAME \
  --workflow .github/workflows/deploy.yml --worker effect-ci-oidc-cf
```

## Keep your deploy script

Your project keeps its ordinary `cf` configuration and `cf deploy` script. Nothing
in them knows about OIDC:

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

[`package.json`](./package.json#json=scripts "source 'cf deploy'")

## Wrap the deploy in GitHub Actions

Add a workflow with `id-token: write` and wrap the deploy command with
`effect-ci oidc --worker <name> --`:

[`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml "source {6,18-20}")

The wrapper supplies a 15-minute Cloudflare credential only to the deploy command
and revokes it when that command exits. It can edit that one Worker.

## Check the deployment

[`verify.mjs`](./verify.mjs) fetches the deployed Worker on
`workers.dev` and checks its response.

## Related

[Credential service](../../apps/github-actions-runner/OIDC.md)
and [CLI commands](../../packages/cli/README.md).
