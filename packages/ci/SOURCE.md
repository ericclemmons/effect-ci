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

`source.changes(comparison?)` returns either known paths and comparison revisions,
or an unknown result with a reason. Use it when diagnostics or a custom decision
need more than a boolean. Planning returns an unknown comparison. A list of
3,000 or more paths is unknown: GitHub caps a comparison at 3,000 files, so a
list that long may be missing changes. A Git checkout with modified, staged,
deleted or untracked files is unknown too.

[Inspect the comparison](../../examples/workspace/.agents/ci/actions.ts#symbol=compare "source")

The optional comparison is a `CI.SourceComparison`, such as `{ base: "main", mergeBase: true }`
for a pull request's branch-point diff.

[Comparison](./src/source-changes.ts#symbol=SourceComparison "source")

[Result contract](./src/source-changes.ts#symbol=SourceChanges "source")

## checkout

`yield* source.checkout()` gets the workspace for the selected source. Calling
`checkout()` creates no files: the provider runs when you yield the Effect.
The local CLI uses the project directory. A hosted provider may restore an
immutable revision; checkout does not choose a runner or install tools.

`source.checkout({ directory: "app" })` starts the workspace in `app` after
checkout. It uses the same relative paths as `workspace.directory("app")`
and does not limit which files are fetched.

Existing workflows can still yield `source.checkout` directly. Host adapters
continue to provide an Effect as `RunOptions.source.checkout`.

[Checkout into a project directory](../../examples/workspace/.agents/ci/actions.ts#symbol=checkout "source")

[Artifacts](../../examples/artifacts-source) ·
[Durable Objects](../../examples/durable-object-source) ·
[GitHub / local Git](../../examples/source-providers) ·
[GitLab](../../examples/gitlab-source) · [R2](../../examples/r2-source)
