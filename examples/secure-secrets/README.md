# Pass a secret to a command with CI.env

Use `CI.env` just before the first command that needs the secret. Here, both
commands run in the same step. Only the second sees `DEMO_KEY`.

[Need 22: before and after CI.env](./need-22.ts#L5-L7 "source")

The host must allow the name. Run with the public dummy value:

```sh
cd examples/secure-secrets
DEMO_KEY=demo-only EFFECT_CI_ENV=DEMO_KEY effect-ci --workflow need-22.ts run --format=text
```

The second [check](./check.mjs) also writes the fixed dummy text. The CLI
replaces it before showing the output:

```text
DEMO_KEY absent
DEMO_KEY present
Fixture: [redacted]
```

Later commands in the step also receive the key. Other steps, nested actions
and retries start without it. The runner redacts the value from command output.
On Cloudflare, [reusable checks and durable recording](../../packages/ci/SECRET.md#cloudflare-caching-and-durable-recording)
keep working. Rotating a value alone does not invalidate a cached pass.

## Compare with GitHub Actions

GitHub Actions uses `env:` to pass a secret to a step:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L17-L20 "source")

## Less common: read a secret in workflow code with CI.secret

Use `CI.secret` when workflow code needs a redacted value and commands should
not receive it. This action returns an Effect `Redacted<string>`:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source 'CI.secret(\"GITHUB_TOKEN\")'")

The workflow runs that action:

[`.agents/ci.ts`](./.agents/ci.ts "source")

From the same directory, with an inert test value in `GITHUB_TOKEN`:

```sh
effect-ci run
```

## Resolve the secret on a host

Local resolution uses the process environment. The host adapter supplies its own
resolver, backed by a Worker secret binding. The value stays in trusted
Worker memory:

[Host adapter](../../test/apps/example-runner/src/secure-secrets.ts#symbol=SecureSecretsWorkflow "source 'secrets:'")

[Outbound authentication](../secret-outbound) shows how a workload can request
an authenticated operation without receiving the credential.
