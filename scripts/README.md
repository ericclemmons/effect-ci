# Repository validation

Run `pnpm check` for type checks, lint and the package, docs, example and workflow
checks. `pnpm lint` runs only the lint.

- `examples.ts` (`pnpm examples [name...]`) runs examples as a host does, without Docker or Cloudflare: queue, land,
  main, then an empty commit, which must reuse every check. It also copies each
  one out and installs `effect-ci` packed from this checkout, or `--release <version>` from npm, as a user would. `--against <commit>` runs
  that commit first, its effect-ci and its examples, shows both side by side, and fails only for what got worse; `--out <folder>` keeps the seconds as JSON.
- `lint.ts` checks the types of every file and lints it in one Oxlint pass, with [every
  Effect rule as an error](../oxlint.config.ts), and compares the counts with
  `lint-baseline/`. The docs application uses its Astro build; the independent
  vite-react-cloudflare starter has its own type check in `check.ts`.
- `lint.test.ts` proves that the rules reject bad code, and that every rule in the installed
  `@effect/tsgo` is an error unless the config turns it off.

`@effect/tsgo` is pinned to 0.79.0, which supports TypeScript 7.1.1-rc, Oxlint 1.98.0 and
oxlint-tsgolint 7.1.2000; upgrade the four together. `pnpm prepare` patches TypeScript and
Oxlint with the Effect rules, and `pnpm check` runs it again, so a cached install can't skip
them. The root tsconfig turns the language server's own diagnostics off, so an editor with the
Oxlint extension reports each problem once.

The rules that are off, and why, are in `oxlint.config.ts`. Any Effect module may be used, also an
unstable one such as `effect/Graph` or `effect/Supervisor`. Effect is pinned to 4.2.1; an
upgrade must revalidate the unstable modules in use. Tests and fixtures get only the type check
until the packages and the host are clean.

Promise and filesystem adapters now expose typed failures with the original
cause retained. Async CI actions preserve already-tagged errors, including
command diagnostics. Cloudflare action boundaries preserve recognized command
and checkpoint errors, and native retry decisions still receive the original
failure before it crosses back into Effect.

Zero-argument host service operations are Effect values, such as
`SourceService.checkout`.
Providers put side effects inside `Effect.sync`, `Effect.tryPromise`, or
`Effect.suspend` so constructing a service does no work and running an operation
again executes it again. Parameterized methods and CI action functions remain
functions.
