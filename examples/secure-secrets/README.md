# Keep secrets out of job logs and containers

Declare the credential an action needs without putting its value into plans,
logs, or command environments.

The runner resolves a redacted value. Consume it through a trusted host-side
capability—not by interpolating it into a shell command.

The snippets on this page come from this example's files and its host, which CI
runs end to end.

## Declare the secret in an action

In `.agents/ci/actions.ts`, ask for the secret by name with `CI.secret`. The
action returns an Effect `Redacted<string>`, so its value stays out of plans and
logs:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source 'CI.secret(\"GITHUB_TOKEN\")'")

The workflow runs that action:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Try it

With an inert test value in `GITHUB_TOKEN`:

```sh
cd examples/secure-secrets
effect-ci run
```

## Resolve the secret on a host

Local resolution uses the process environment. The host adapter supplies its own
resolver, backed by a Worker secret binding. The value stays in trusted
Worker memory:

[Host adapter](../../test/apps/example-runner/src/secure-secrets.ts#symbol=SecureSecretsWorkflow "source 'secrets:'")

[Outbound authentication](../secret-outbound) shows how a workload can request
an authenticated operation without receiving the credential.

## Compare with GitHub Actions

For a command that needs the credential itself, use `CI.env` instead of
`CI.secret`. Only subsequent commands in this step receive the key.

[Need 22: pass a secret to a command](./need-22.ts "source")

[Check for the key without printing it](./check.mjs "source")

With a dummy `DEMO_KEY` already exported, run from this example:

```sh
EFFECT_CI_ENV=DEMO_KEY effect-ci --workflow need-22.ts run
```

GitHub Actions passes the secret into the step's environment, where the command
can read it:

[`.github/workflows/github.yml`](./.github/workflows/github.yml#L17-L20 "source")
