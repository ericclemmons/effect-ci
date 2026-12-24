# Skip steps that already passed with the same inputs

> [!NOTE]
> Runs inside this repository only: `@effect-ci/github` is not on npm.

Avoid repeating a step that already passed for the same traced inputs, on any
commit: after a rebase or a squash merge too.

> [!NOTE]
> This is a prototype: reuse can miss a changed input. Where a wrong reuse would matter,
> run with `--force` or pipe the step through `CI.always`.

The snippets on this page come from this example's files, which CI runs end to
end.

## Write the step

Create `.agents/ci/actions.ts`. A step needs no marker: any step can be
reused while its traced inputs are unchanged ([CI.always](../../packages/ci/ALWAYS.md) opts out):

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts "source {9-13}")

## Configure a check cache

Create `.agents/ci.ts`. Its `local` export configures an
`inputEvidenceCheckCache`, which keeps signed input evidence in Git notes. With
only `EFFECT_CI_CHECK_PUBLIC_KEY` set, it reads and verifies signed results.
With `EFFECT_CI_CHECK_PRIVATE_KEY` also set, it writes them too. Set the private
key only on a trusted runner, such as a GitHub Actions job with
`id-token: write`; never on a developer's or agent's machine. Without a public
key, the step always runs.

[`.agents/ci.ts`](./.agents/ci.ts "source {14-20}")

Notes go under `refs/notes/effect-ci-inputs` unless you set `ref`.

## Try it

```sh
cd examples/verification-evidence
effect-ci run
```

A trusted runner runs the step with the writer configured and pushes the notes;
a reader with the enrolled public key can reuse the result while every traced
input matches. Missing or mismatched signatures, or a changed traced input, run the
step normally.

The host chooses trusted signers and input contracts. A PR cannot enroll its
own key. Working-tree edits and a different commit require fresh checks.

This example uses Git notes; the deployed host's
[own reuse](../../apps/effect-ci/SELF-HOST.md#the-host-reuses-its-own-passes) rests on its
record, not on signatures. Build-output caching and PR approval are separate decisions.

## Survive rebases and squashes

Commit evidence stops matching once a PR is rebased or squashed. Input evidence
reuses a check run through Vite+ (a package.json script) when the files its
trace saw are unchanged and no env var is set that wasn't when it passed, on any
commit. The notes list the names of the runner's env vars, never their values. A check whose Vite+ task declares an env
var that is set, or that reads an untracked `.env` file, leaves no evidence.

[Source](./.agents/ci/actions.ts#symbol=inputsLint "source")

After the run, the writer asks Vite+ which files it traced the check reading and signs a
SHA-256 digest of each. A reader recomputes every digest in its own checkout. It
needs no Vite+ cache, only the `refs/notes/effect-ci-inputs` ref:

```sh
git fetch origin refs/notes/effect-ci-inputs:refs/notes/effect-ci-inputs
EFFECT_CI_CHECK_PUBLIC_KEY="$(cat public.pem)" \
  effect-ci run --workflow examples/verification-evidence/.agents/ci/inputs.ts
```

You don't need the `local` export for this. When `EFFECT_CI_CHECK_PUBLIC_KEY` is
set, `effect-ci run` wires input evidence itself, keyed to the project's Git
repository. Each key is a PEM or a path to one. It signs with
`EFFECT_CI_CHECK_PRIVATE_KEY` only on a trusted runner (GitHub Actions with
`id-token: write`); anywhere else it ignores that key, says so, and only verifies.
The Effect CI host ignores both keys and reuses only its own passes. A `checkCache` from your own
`local` export takes precedence. In code, import it from `effect-ci/input-evidence`.

The [test](./.agents/ci/tests/input-evidence.test.ts) squashes a docs edit
into a new commit, then reuses the pass in a fresh clone. Changing `app/index.js`
runs the check again.

Limits:

- Only the writer's trace decides what counts as an input. Sign only runs of
  trusted code, such as `main`. The traced process could hide reads from fspy.
- A trace that saw no project files is never signed. On macOS, Vite+ cannot trace
  TypeScript 7.0's `tsc` ([vite-task#587](https://github.com/voidzero-dev/vite-task/issues/587));
  use TypeScript 7.1 (`typescript@rc` until it is stable).
- Local checkouts only. Commands without a Vite+ trace always run.

[Input evidence](../../packages/ci/src/input-evidence.ts#symbol=inputEvidenceCheckCache "source")

## Compare with GitHub Actions

Conventional GitHub Actions reruns the check every time:

[GitHub Actions comparison](./.github/workflows/github.yml#L11-L17 "source")
