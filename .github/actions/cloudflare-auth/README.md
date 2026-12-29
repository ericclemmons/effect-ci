# Cloudflare authentication for GitHub Actions

This action gives subsequent job steps temporary Cloudflare credentials. Normal
deployment commands such as `cf deploy` do not need an authentication wrapper.
Grant the job `id-token: write`; no Cloudflare or Access secret belongs in GitHub.

[Tutorial workflow](../../../examples/walkthrough/tutorial/oidc.example.yml "source")

## Credential service

The [runner app](../../../apps/github-actions-runner/OIDC.md) exchanges the job's
signed identity for a token. Its operator allows exact repositories, branches,
workflows and Workers. Copying the action does not grant authority.

The service origin is read in this order: the `broker-url` action input,
`EFFECT_CI_REMOTE_URL` in the job environment, that key in the checkout's `.env`,
then `issuer` in `.cloudflare/ci/oidc.json`. These files store public configuration,
not credentials. The action reads them from `GITHUB_WORKSPACE`.

The `worker` and `scopes` inputs request the operator's allowed policy. Scopes
default to `workers:edit`.

`enroll: "true"` first asks the service to allow the current `GITHUB_REPOSITORY`
(`POST /api/oidc/repositories`). No service in this repository answers that request.

## Credential lifetime and cleanup

The action masks the token and cleanup receipt, exports `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID` through `GITHUB_ENV`, and saves only cleanup state for
its post hook. The post hook runs even if a later step fails. Revocation failure
fails cleanup; the token still expires within 15 minutes of issuance. Abruptly
terminated jobs rely on that expiry if the post hook cannot run.
