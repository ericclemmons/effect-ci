# CI.env and CI.secret

## CI.env

Use `CI.env` to pass a secret to commands. Only the second `exec` sees `DEMO_KEY`:

[Before and after CI.env](../../examples/secure-secrets/need-22.ts#L5-L7 "source")

```text
DEMO_KEY absent
DEMO_KEY present
Fixture: [redacted]
```

What started the run is hidden from commands too, but isn't secret: `CI.env("GITHUB_REF")` passes
the branch on, and the step then runs again on another one.

`CI.env` returns no value. Subsequent workspace and toolchain commands in this
step or action receive the variable. Each attempt starts fresh. Nested actions
and other steps do not inherit the grant. Plans list the name, never the value.

On a host, steps in one sequence share a machine: another step there could act with the deploy's access while
the run lasts.

On a host, set it with [`ci secrets set`](../../apps/effect-ci/SELF-HOST.md#secrets). The commands then get a placeholder,
and the host puts the real value in requests to the hosts you named.

Locally, supply the key to the CLI and list its name in `EFFECT_CI_ENV`.
Listed names are withheld from child processes even before the first lookup.
Custom resolvers must list permitted names in `allowEnv`; the executor must
support isolated bindings. Missing permissions or values fail with `SecretError`.

```text
NPM_TOKEN isn't set. Set it, or write CI.optional(CI.env("NPM_TOKEN")) if the step works without it.
```

With `CI.optional`, setting the name later, or taking it away, runs the step again. A secret the host has but keeps from this
run, such as a deploy token on a branch, always fails the step.

Only grant access to trusted commands. The runner scrubs literal bound values
of any length from stdout, stderr and failure diagnostics. Local bound commands
report output at exit so split writes cannot reveal the value. Files and
transformed values are outside this protection.

[Run the example](../../examples/secure-secrets)

### Cloudflare caching and durable recording

`CI.env` keeps reusable checks and durable command recording enabled. The
runner includes the sorted variable names in signed check identities, never
their values. Rotating a key does not invalidate a pass. Use a regular step
instead of a reusable check when the command tests the credential itself.

The runner scrubs both streams before caching or checkpointing. Enrolled
containers that capture command output use Node.js to redact it before
writing recovery files. Workflows also marks the step `sensitive: "output"`
so [completion events hide the entire result](https://developers.cloudflare.com/workflows/build/subscribe-to-instance-events/#sensitive-outputs).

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
