# CI.Source

Use `yield* CI.Source` to read the source selected by the host. Actions use one
contract whether the files come from Git, a local directory, or object storage.
The host owns the provider, credentials, and revision.

## changed

`source.changed(patterns, comparison?)` answers whether matching paths changed.
Unknown comparisons return `true`, so missing evidence runs the work. Patterns
are relative to the repository. The host's event normally chooses the comparison;
an explicit `{ base, head?, mergeBase? }` can override it.

[Skip unchanged inputs](../../examples/conditional-deploy/.agents/ci/if-else.ts#symbol=default "source")

[Changed-file solution](../../examples/conditional-deploy)

## changes

`source.changes(comparison?)` returns the changed paths and the two revisions
it compared, or `unknown` with a reason. Use it when a boolean is not enough,
such as to log what changed. On a branch with one commit after `main`:

```ts
const changes = yield* source.changes({ base: "main", mergeBase: true })
```

```json
{
  "status": "known",
  "paths": ["src/main.tsx"],
  "base": "bc2bd96363f4c182d3a25322114da09e69ef8523",
  "head": "27528d02fdd8dcb1ee1980df94bea474da7064f1"
}
```

Without a comparison, it uses the event's: a pull request compares with its
base, and a push with the previous head. A local run compares with where your
branch left `origin/HEAD`, your remote's default branch.

The result is `unknown` when:

| `reason` | Why |
| --- | --- |
| `plan` | `effect-ci plan` reads no history. |
| `no-baseline` | The event has nothing to compare against, such as a manual run on the host. |
| `unavailable` | Uncommitted changes in a Git checkout, no `origin/HEAD`, or 3,000 or more paths (GitHub caps a comparison at 3,000 files). |

[`SourceComparison`](./src/source-changes.ts#symbol=SourceComparison "source")

[`SourceChanges`](./src/source-changes.ts#symbol=SourceChanges "source")

## checkout

`yield* source.checkout()` gets the workspace for the selected source. Calling
`checkout()` creates no files: the provider runs when you yield the Effect.
The local CLI uses the project directory. A hosted provider may restore an
immutable revision; checkout does not choose a runner or install tools.

`source.checkout({ directory: "app" })` starts the workspace in `app` after
checkout. It uses the same relative paths as `workspace.directory("app")`
and does not limit which files are fetched.

[Checkout into a project directory](../../examples/workspace/.agents/ci/actions.ts#symbol=checkout "source")

[Artifacts](../../examples/artifacts-source) ·
[Durable Objects](../../examples/durable-object-source) ·
[GitHub / local Git](../../examples/source-providers) ·
[GitLab](../../examples/gitlab-source) · [R2](../../examples/r2-source)
