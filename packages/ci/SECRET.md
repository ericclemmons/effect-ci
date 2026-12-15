# CI.secret

Use `CI.secret(name)` to declare a secret requirement without putting its value
in the workflow plan. Execution returns an Effect `Redacted<string>`; missing
values fail with `SecretError`.

[Declare and resolve a secret](../../examples/secure-secrets/.agents/ci/actions.ts#symbol=authenticate "source")

Planning records the name and uses an empty redacted placeholder. The default
local resolver reads the process environment; a host can supply its own resolver.
Redaction does not prevent a caller from deliberately revealing a value or
putting it in a shell command. Keep credential use in trusted host capabilities
when workloads should not receive the credential.

[Redaction](../../examples/secure-secrets) ·
[Host-authenticated requests](../../examples/secret-outbound)

## CI.env

`yield* CI.env("DEMO_KEY")` uses the same resolver but returns no value. It
passes `DEMO_KEY` to subsequent workspace commands in this step or action
body, including toolchain commands. Each attempt starts fresh. Nested actions
and other steps do not inherit the grant. Plans list the name, never the value.

[Pass a secret to a command](../../examples/secure-secrets/need-22.ts "source")

Locally, supply the key to the CLI and list its name in `EFFECT_CI_ENV`.
Listed names are withheld from child processes even before the first lookup.
Custom resolvers must list permitted names in `allowEnv`; the executor must
support isolated bindings. Cloudflare supports them without durable command
recording. Missing permissions or values fail with `SecretError`.

Only grant access to trusted commands. The runner scrubs literal bound values
of any length from stdout, stderr and failure diagnostics. Local bound commands
report output at exit so split writes cannot reveal the value. Files and
transformed values are outside this protection.

## scrubSecrets

`CI.scrubSecrets(text)` replaces every resolved secret value (4 characters or
longer) with `[redacted]`. Runners apply it to command output; use it for any
text you log yourself.

[Scrub secrets](./src/index.ts#symbol=scrubSecrets "source")
