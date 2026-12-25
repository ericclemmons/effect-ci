<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

## How we work

This is an autorepo: agents manage it. Agents may write and edit PR descriptions,
and post PR comments and review replies, without asking first.

This is a prototype. Test real-world examples end to end, not the implementation.
Don't write tests that lock a buggy prototype in place by asserting its internal
details.

Always update tests when user-facing behavior changes. Runnable user-facing
examples are the acceptance criteria; keep tests aligned with those examples
instead of preserving old implementation details. Test updates do not require
separate permission.

What the host decides (landing, reuse, approvals, shipping, ownership, access) is in
[`apps/effect-ci/domain`](apps/effect-ci/domain). People own those scenes and rules, agents
own the code. When one fails, the code is wrong. Change one only when somebody asked for that
behavior, and say so in the pull request. A new case of a decision is a scene there, not a new test.

Keep moving. Stop and ask at one-way doors: irreversible changes, destructive
operations, or decisions that need authority we do not have. Two-way doors swing
freely. Walk through them: try reversible changes and learn from running them
before making a one-way decision.

We are figuring out what actually works. Prefer a small working end-to-end proof
over polishing a speculative design. Once it works, we can work backwards to
make it more correct, secure, and general. Keep changes recoverable and state
what the evidence proves—and what it does not. Do not call a prototype production-ready.

This is permission to act within the task, not to expose secrets, bypass explicit
approval boundaries, silently spend an unapproved budget, or perform destructive
actions. If one path is blocked, keep working on the useful reversible work.

## Documentation

Keep READMEs beside their code; `apps/docs` reads them directly into Nimbus.
Use standalone Markdown links with the title `"source"` for code examples instead
of copied code fences. Select declarations with `#symbol=name` or JSON properties
with `#json=key`. See `apps/docs/README.md` for the authoring convention.

Public API follows Effect casing: PascalCase for types, classes, services/tags,
namespace objects and schemas; camelCase for every function and value. `CI`
(`@effect-ci/ci`, `effect-ci` on npm) is the public surface; runtime internals
that only the CLI, runners and hosts use live in `@effect-ci/ci/internal`. The
docs build fails on gaps (`apps/docs/scripts/api-reference.test.mjs`): an
undocumented `CI` export, wrong casing, a CLI command or flag missing from
`packages/cli/README.md`, or an `EFFECT_CI_*` variable that is neither
documented nor in the test's internal allowlist.

Docs are read by developers and agents: show code, terminal output and diffs
instead of prose that describes a feature, using tabs to save space. Keep every
comparison apples-to-apples: the same commands and inputs on both sides, with
real numbers and the real reason for each difference.

## Fastest checks after an edit

Run the narrowest one that can fail, then widen:

| After | Run | Takes |
|---|---|---|
| one file | `node_modules/.bin/oxlint --type-check path/to/file.ts` (also lists its known violations) | 1 s |
| any edit | `node scripts/lint.ts` (types and lint of the whole repository) | 7–13 s |
| a file with a test beside it | `node --test path/to/file.test.ts` | seconds |
| the host's pages (`apps/effect-ci/repo-browser`) | `pnpm --dir apps/effect-ci build:repo-browser` (doesn't check types; `lint.ts` does) | 5–9 s |
| before a pull request | `pnpm check` | about 5 minutes, nearly all of it the CLI tests |

## Effect lint

`pnpm lint` checks types and lints in one Oxlint pass: TypeScript's errors, every Effect rule as
an error, and our own bans on `throw` and `try` (`oxlint.config.ts`). `pnpm check` includes it.
Violations that were already there are counted per file and rule in `lint-baseline/`, one file per
package. It fails only where a file's count goes up, so a pull request doesn't touch the baseline.
Tests and fixtures get only the type check and the `mistakes` rules for now. Until `strict` is on in `scripts/lint.ts`, a rule that
already has known violations only warns.

- New code follows every rule: Schema instead of `JSON.parse`, tagged errors instead of
  `throw`, `yield*` instead of `async`, Config instead of `process.env`.
- Cleaned files up: `node scripts/lint.ts --lower` lowers their counts. Never raise one by hand.
- Moved, split or renamed a file: `node scripts/lint.ts --move`.
- A real edge that must stay plain (a Worker entry point, a script embedded in a Container):
  `// oxlint-disable-next-line effecttsgo/<rule> -- <why>`.

See `scripts/README.md` for the versions and the rules that are off.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `packages/ci/node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `packages/ci/node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `packages/ci/node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `packages/ci/node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Oracle-specific lint: not available here (the repository has no ESLint, and typescript-eslint
  does not support its TypeScript 7 yet).
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them): `pnpm --filter @effect-ci/ci check`.
- Oracle files: `packages/*/src/**/*.oracle.ts`, each package with its own
  `vitest.oracle.config.ts`. Run them all with `node scripts/oracles.ts` (the packages at once; `node scripts/oracles.ts 2/6` runs the second of six shards; CI traces the files in `scripts/test-groups.json` and shards the rest); CI runs them once after each release, on main as it is then (the run names the commit), not on pull requests: `afterRelease` in `.agents/ci.ts`).
  Gap check, from the package directory, with `--config vitest.oracle.config.ts --seed 20261205`:
  - `packages/ci`: `pnpm exec oracle-gaps --package . --source src/source-changes.ts,src/paths.ts,src/directory-deployment.ts,src/demand-order.ts …`
  - `packages/cli`: `pnpm exec oracle-gaps --package . --source src/source-comparison.ts …`
  - `packages/cloudflare`: `pnpm exec oracle-gaps --package . --source src/check-cache.ts,src/check-evidence.ts,src/output-manifest.ts …`

<!-- END @tanstack/oracles -->
