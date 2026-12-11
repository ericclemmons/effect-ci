# Repository validation

Run `pnpm check` for Effect validation followed by the existing package, docs,
example and workflow checks. `pnpm lint` (or `pnpm check:effect`) runs only the
Effect validation and its compiler/language-server smoke tests.

Effect's TypeScript 7 language server includes its type-aware lint rules. All
default warning and suggestion rules are configured as errors in the root
tsconfig. Rules that are off by default remain off. The smoke test checks every
warning and suggestion rule in the
installed schema, rejects deliberately broken code, and requests a real Effect
diagnostic over LSP. It also checks that corrected code passes.

`@effect/tsgo` is pinned to 0.74.2. It does not support the repository's TypeScript
7.1.1-rc yet, so `effect-typescript` installs the supported 7.1.0-beta alongside it.
The prepare script patches that compiler, and Effect validation runs it again
before checking, so cached installs cannot silently bypass the rules. Effect
validation uses the patched compiler explicitly; the original TypeScript checks still run.
The checked-in VS Code settings select the same patched SDK for editing. Other
LSP clients can launch `node node_modules/effect-typescript/bin/tsc --lsp --stdio`.
Run `pnpm prepare` after installation if opening an editor before validation.

The checker covers package, application, verification and top-level example
tsconfigs. The docs application uses its Astro build; the independent
vite-react-cloudflare starter and nested overlay fixtures are validated by their
existing scaffold/build tests, in their destination projects.
Temporary extending configs apply the same warning-as-error policy to copy-out
examples without adding a dependency on the repository root to their tsconfigs.

API allowances are intentional: `effect/Glob` implements the
[adopted path-matching decision](../docs/adr/2026-11-04-effect-globs.md),
`effect/Supervisor` lets the runtime see which fiber forked which, so sequential
`yield*` and `Effect.all` branches get their plan order
([demand-order.ts](../packages/ci/src/demand-order.ts)), and
`effect/Graph` implements CLI plan rendering. The Alchemy provider adapter and its HTTP contract tests use
`effect/http/HttpClient`, `HttpClientRequest` and `FetchHttpClient`, matching
Alchemy/Distilled’s transport. Their experimental/unstable rules remain errors
for other modules. The allowed modules are pinned through Effect 4.2.1; upgrades
must revalidate their behavior.

Promise and filesystem adapters now expose typed failures with the original
cause retained. Async CI actions preserve already-tagged errors, including
command diagnostics. Cloudflare action boundaries preserve recognized command
and checkpoint errors, and native retry decisions still receive the original
failure before it crosses back into Effect.

Zero-argument Effect service operations are Effect values: use
`yield* source.checkout`, `yield* node.install`, and `yield* staticAssets.capture`.
Providers put side effects inside `Effect.sync`, `Effect.tryPromise`, or
`Effect.suspend` so constructing a service does no work and running an operation
again executes it again. Parameterized methods and CI action functions remain
functions.
