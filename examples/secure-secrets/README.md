# Pass a secret to a command with CI.env

Pipe `CI.env` onto the command that needs the secret. Both commands run in the
same step. Only the second sees `DEMO_KEY`.

[Need 22: one command gets the key](./need-22.ts#L6-L7 "source")

Run with the public dummy value:

```sh
cd examples/secure-secrets
DEMO_KEY=demo-only effect-ci --workflow need-22.ts run --format=text
```

The second [check](./check.mjs) also writes the fixed dummy text. The CLI
replaces it before showing the output:

```text
DEMO_KEY absent
DEMO_KEY present
Fixture: [redacted]
```

Pipe it onto the step instead to give every command in it the key
([CI.env](../../packages/ci/SECRET.md)).

## Compare with GitHub Actions

GitHub Actions uses `env:` to pass a secret to a step:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L17-L20 "source")

## Less common: read a secret in ci.ts

`yield*` the `Config` itself, and no command gets the value. This step returns
an Effect `Redacted<string>`:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source 'Config.Redacted(\"GITHUB_TOKEN\")'")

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
