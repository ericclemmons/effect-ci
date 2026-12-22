# CI.env

## CI.env

A command sees `PATH`, `HOME`, `CI` and what `CI.env` gives it. Each variable is a fixed value or an
Effect [`Config`](https://effect.website/docs/configuration/):

```ts
import * as Config from "effect/Config"

export const publish = CI.step("publish", function* () {
  const workspace = yield* install
  yield* workspace.exec("pnpm build")
  yield* workspace.exec("npm stage publish *.tgz").pipe(
    CI.env({ NPM_TOKEN: Config.Redacted("NPM_TOKEN") }),   // a secret, this command only
  )
  yield* workspace.exec("node report.mjs")                 // no token
}).pipe(CI.env({
  REGISTRY: Config.String("REGISTRY"),                     // every command in this step
  NODE_ENV: "production",                                  // a fixed value
}))
```

- A command's own variables win over its step's. Neither reaches a step it depends on.
- A variable that isn't set fails the step before the command starts:
  `REGISTRY is not set` (a `CI.VariableError`). Give it a default with `Config.withDefault`, or leave it unset with `Config.option`.
- A failing command lists the variables that were set but not declared, by name.

[Run the example](../../examples/secure-secrets)

### What reruns a step

| Declared with | On your machine | On your host |
| --- | --- | --- |
| `Config.String` and any other plain value | a new value reruns the step | a new value reruns the step |
| `Config.Redacted` | a new value doesn't: a secret counts by name | a new value reruns the step |

The host compares values by a hash made with its own key. The hash stays in the host's records: never
in a Container, a receipt, a log or a run page.

A value read with `process.env` in `ci.ts` isn't recorded. Read it with `Config`.

### Secrets

Declare a secret with `Config.Redacted`. The plan lists its name, and a host grants it only to the
check that declares it. Output shows `[redacted]` in its place.

`EFFECT_CI_ENV` lists the names that are secrets (a host sets it). Reading one as plain fails:
`NPM_TOKEN is a secret: declare it with Config.Redacted("NPM_TOKEN")`.

Scrubbing matches the whole value. A file a command writes, or part of a value, isn't covered.

## Read a value in ci.ts

`yield*` the same `Config` in a step. No command gets it:

[Read a secret in a step](../../examples/secure-secrets/.agents/ci/actions.ts#symbol=authenticate "source")

Yield it in the step itself, one secret at a time. Inside another Effect, such as `Effect.all`,
nothing says whether it's a secret, so the step runs every time.

While planning, a secret and an unset string read as empty. Give any other type a default.

Keep the value in a [trusted host capability](../../examples/secret-outbound)
when the workload should never receive it.

## Bring your own secrets

`secrets.resolve` looks a secret up by name, and `secrets.allowEnv` lists the ones commands may get:

[A resolver](../../test/apps/example-runner/src/demo-secret-resolver.ts#symbol=demoSecretResolver "source")

## scrubSecrets

`CI.scrubSecrets(text)` replaces every resolved secret value (4 characters or
longer) with `[redacted]`. Runners apply it to command output; use it for any
text you log yourself.

[Scrub secrets](./src/index.ts#symbol=scrubSecrets "source")
