# CI.env and CI.secret

## CI.env

Use `CI.env` to pass a secret to commands. Only the second `exec` sees `DEMO_KEY`:

[Before and after CI.env](../../examples/secure-secrets/need-22.ts#L6-L8 "source")

```text
DEMO_KEY absent
DEMO_KEY present
Fixture: [redacted]
```

`CI.env` returns no value. Subsequent workspace and toolchain commands in this
step or action receive the variable. Each attempt starts fresh. Nested actions
and other steps do not inherit the grant. Plans list the name, never the value.

Locally, supply the key to the CLI and list its name in `EFFECT_CI_ENV`.
Listed names are withheld from child processes even before the first lookup.
Custom resolvers must list permitted names in `allowEnv`; the executor must
support isolated bindings. Cloudflare supports them without durable command
recording. Missing permissions or values fail with `SecretError`.

Only grant access to trusted commands. The runner scrubs literal bound values
of any length from stdout, stderr and failure diagnostics. Local bound commands
report output at exit so split writes cannot reveal the value. Files and
transformed values are outside this protection.

[Run the example](../../examples/secure-secrets)

## CI.secret

In the less common case where workflow code needs the value, use `CI.secret(name)`.
It uses the same resolver as `CI.env` but returns an Effect `Redacted<string>`
without passing the secret to commands. Planning uses an empty redacted
placeholder. A missing value fails with `SecretError`.

[Read a secret in an action](../../examples/secure-secrets/.agents/ci/actions.ts#symbol=authenticate "source")

Keep the value in a [trusted host capability](../../examples/secret-outbound)
when the workload should never receive it.

## scrubSecrets

`CI.scrubSecrets(text)` replaces every resolved secret value (4 characters or
longer) with `[redacted]`. Runners apply it to command output; use it for any
text you log yourself.

[Scrub secrets](./src/index.ts#symbol=scrubSecrets "source")
