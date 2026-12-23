# Call a private API without giving the job a token

Let a container request an authenticated operation while the credential stays
with the host.

The command sends a placeholder to `http://credential.test/verify`. The
[host proxy](../../test/apps/example-runner/src/secret-outbound.ts) accepts that
fixed operation, substitutes its credential, and returns only a success bit.

The snippets on this page come from this example's files and its host, which CI
runs end to end.

## Call the virtual hostname from a check

In `.agents/ci/actions.ts`, the command sends a placeholder bearer token to
`credential.test`. It also fails if the credential appears in its environment:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source 'http://credential.test/verify'")

The workflow runs that check:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Intercept the hostname on the host

The host's container class routes outbound HTTP for `credential.test` to a host
entrypoint, keyed to this container:

[Host container](../../test/apps/example-runner/src/secret-outbound.ts#symbol=SecretWorkspaceContainer "source 'interceptOutboundHttp'")

The entrypoint replaces the placeholder with the host-held credential and
forwards the request:

[Credential proxy](../../test/apps/example-runner/src/secret-outbound.ts#symbol=SecretOutbound "source")

The example keeps an inert per-container test credential in a Durable Object.
A real integration should resolve its own host-held secret and restrict the
allowed operation:

[Test credential vault](../../test/apps/example-runner/src/secret-outbound.ts#symbol=CredentialVault "source")

The host Workflow runs the Effect CI workflow in that container:

[Host Workflow](../../test/apps/example-runner/src/secret-outbound.ts#symbol=SecretOutboundWorkflow "source")

## Run in the local Cloudflare runtime

This Worker serves the same host classes under `cf dev`:

[`src/worker.ts`](./src/worker.ts "source")

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

```sh
pnpm --filter effect-ci-secret-outbound-fixture dev
node scripts/local-workflow.ts effect-ci-secret-outbound local-1 '{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"main"}'
```

The local Container runtime intercepts `credential.test` too, so the request is
authenticated without the credential entering the container.

## Run on Cloudflare

After configuring the [example host](../../test/apps/example-runner):

```sh
cf workflows instances create effect-ci-example-secret-outbound --body '{"instance_id":"secret-outbound-1","params":{"repository":"https://github.com/ericclemmons/effect-ci.git","revision":"FULL_COMMIT_SHA"}}'
```

## Limits

The virtual hostname requires the host interceptor; `effect-ci run` without a
Container fails with `getaddrinfo ENOTFOUND credential.test`. `.test` is a reserved
name, so the request never reaches a real server. Other internet access is not blocked by this example.
