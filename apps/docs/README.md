# Documentation

Public site: https://effect-ci-docs.ericclemmons.workers.dev

The Nimbus site reads existing Markdown directly from the repository. Keep
recipe documentation beside its code in `examples/<recipe>/README.md`; service
documentation belongs in `apps/<service>/README.md`. No copied pages or generated
Markdown are committed.

The presentation uses the [Nimbus starter](https://github.com/cloudflare/nimbus/tree/main/packages/nimbus-starter-source).
Its layouts, components, styles, and agent routes live in `src/`; the framework
is pinned to `@cloudflare/nimbus-docs` 0.19.2. `NIMBUS-LICENSE` retains its MIT
license. The site includes navigation filtering, Pagefind search, dark mode,
page copying, Markdown routes, and an `llms.txt` index. Keep the collocated loader
and repository Markdown transform when updating the starter. No CMS sync or
database is needed.

The loader resolves repository links and source snippets before Nimbus renders
them, so HTML, search, and Markdown exports share the same content. The committed
`nimbus.json` records the reviewed starter version; `.nimbus/` is a generated cache.

The About homepage lives outside Getting started. Its checklist links to runnable
examples and distinguishes current capabilities from the simulated future flow.
Getting started → Install renders the root README's setup instructions at `/install/`.

The homepage's "How it works" section is a continuous software-factory
simulation. A team of people each work through agents. Agents iterate with
`effect-ci run --local`, then `effect-ci run check` has the hosted runner check
and sign the commit; a failing check sends the agent back to fix it. Agents push
and open a pull request on GitHub, which stays the source of truth. People
review and merge, and `main` reuses the signed checks and only runs the deploy.
The hosted runner is split into Workers (lint, format, verify; millisecond
startup) and Containers (build, test, deploy). Errors in the sample app raise an
event that dispatches a free agent, which opens a fix for review. Hovering a
machine selects its tab in the terminal below the diagram. Signed check reuse,
the Workers/Containers split and the error-to-agent loop are illustrative, not
shipped features.

The simulation is deterministic, so the build renders a moment of it into the
HTML and the browser replays to the same moment before continuing. It pauses off
screen and starts paused when reduced motion is preferred.

[Factory simulation](./src/factory.mjs#symbol=createFactory "source")

`/examples/features/` (`examples/FEATURES.md`) is the Feature parity chart under Reference. This static compatibility
matrix compares execution environments. Rows and applicability
come from `examples/COVERAGE.md`; new example directories are included automatically.
Colors come from a completed GitHub check snapshot for one `main` commit. The
commit link and UTC capture time identify the evidence. The browser makes no
GitHub or readiness API requests, and the matrix works without JavaScript.

The Documentation GitHub workflow runs after the main recipe, monorepo, OIDC or
parallel-recipe workflow completes, including failed runs. It uses its read-only
GitHub token to paginate and deduplicate checks for that exact commit, excluding
its own documentation jobs. It waits up to 30 minutes for remaining checks. A
newer main commit, incomplete results or an API error prevents publication and
leaves the existing site in place. Completed failures still publish red results.
The existing Cloudflare authentication action obtains and revokes a short-lived
OIDC deployment token after the static build passes.

Green ✓ means the mapped check passed; red × means a recorded failure, timeout
or required action. Missing, skipped, cancelled and neutral checks show a gray
em dash (—), because they do not establish success or failure. Not-applicable
cells also show an em dash and do not count toward progress. The columns are
GitHub Actions, Effect CI (local), Effect CI on GitHub Actions, and Effect CI on
Cloudflare. Local Cloudflare runtime checks count as Effect CI (local), and only
native `Cloudflare / <recipe>` checks from the Effect CI App count as Effect CI on
Cloudflare. The page does not infer readiness from historical coverage ticks. The
Effect CI on Cloudflare column reports evidence for that exact
commit, not whether a recipe is supported. For example, npm and pnpm workflows
can run remotely even when that snapshot has no matching native check. Checks
labeled `GitHub Actions / <recipe>` do not establish Cloudflare execution, even
when the Effect CI App publishes them.

The walkthrough comes from
`examples/demo/README.md` at `/walkthrough/`; `/examples/demo/` remains a compatibility route.
Navigation separates Getting started, Guides, Examples, Reference, and Development.
Guides covers GitHub, self-hosting, the ecosystem, and execution evidence. Examples
lists all recipes alphabetically, including newly added examples; the walkthrough
stays under Getting started.

Reference contains Feature parity, the SDK overview, CLI, and `CI.*` APIs. API groups come from the
`CI.*` headings in `examples/README.md`. Each group has a matching page beside the
SDK under `packages/ci/`; its title matches the group and its method headings
become direct links after Overview. APIs without methods link straight to their
page. API groups and methods are alphabetical.
Development contains repository wiring, package internals, and host services.
Source examples are included from their runnable files.

From the repository root, run `pnpm docs:dev` to preview or `pnpm docs:build` to
build the static site. Output is in `apps/docs/dist/`. Local and PR builds reuse
`/readiness.json` from the published site, without GitHub credentials. Every
publication includes this static JSON alongside the HTML for future builds.

To collect a fresh snapshot manually, set `GITHUB_TOKEN` with read access to
contents and checks and `DOCS_READINESS_SHA` to a full main commit SHA, then run
`node apps/docs/scripts/snapshot.mjs --wait`. Build and publish that snapshot with
`DOCS_READINESS_SNAPSHOT=.cloudflare/state/readiness.json pnpm docs:deploy` from an
authenticated Cloudflare CLI session. An existing JSON snapshot can also be
provided through `DOCS_READINESS_SNAPSHOT`, relative to `apps/docs/` or absolute.
Queued or running checks are rejected.

The docs Worker serves static assets only and has no service bindings or secrets.
The `Publish documentation` job in `.github/workflows/docs.yml` publishes `main`
after its checks complete: it collects `/readiness.json`, runs every recipe on the
Effect CI host for the Hosted column (`/hosted.json`), builds and deploys to the
personal account. It needs the repository variable `EFFECT_CI_REMOTE_URL` and the
secrets `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (an Access service token
for the host), `EFFECT_CI_ARTIFACTS_TOKEN` (write access to the host namespace's
`effect-ci-recipes` repository) and `DOCS_CLOUDFLARE_API_TOKEN` (deploys
`effect-ci-docs`). Other builds reuse the last published snapshots.

The Hosted column comes from the host, not from GitHub checks: main's tree is
pushed once to the host's Artifacts namespace, and each recipe runs from
`examples/<recipe>` through the host's project selection. A run that fails, times
out or cannot start is red; a recipe without a run reads "not run".

[Continuous deployment settings](./builds.json "source")

[Snapshot collection](./scripts/snapshot.mjs "source")

[Hosted recipe runs](./scripts/hosted.mjs "source")

[Deployment configuration](./cloudflare.config.ts "source")

## Include code from source

Write a standalone Markdown link with the title `"source"`. It remains a normal
clickable source link on GitHub; Nimbus adds a highlighted snippet from the file.
Paths are relative to the README. For example, the actual site configuration is:

[Site configuration](./astro.config.mjs "source")

In a recipe README, write `[Workflow](./.cloudflare/ci/workflow.ts "source")` to
include that recipe's workflow.

Use an inline-code filename as the link label to show only the snippet on the
site, with that filename as its caption:
``[`vite.config.ts`](./path/to/cache.diff "source")``.
Diff files use highlighted `diff` syntax. GitHub still shows a source link.

To show one TypeScript declaration, append `#symbol=name` (or `#symbol=outer.inner`
for a nested declaration or class member, such as `#symbol=MyWorkflow.run`) to its path. To show one
top-level JSON property, append `#json=key`. Selection uses the source declaration
or JSON key, so moving code does not require updating line numbers. For files
without declarations, such as a Dockerfile, append GitHub's line anchor (`#L3` or
`#L3-L4`); the GitHub link then highlights the same lines.

To highlight part of a snippet, add fence options after `source` in the title.
`{2}` or `{7-8}` highlights lines, counted from the first line of the snippet.
A quoted string highlights that text wherever it appears. The other options
also work, such as `ins={3}` and `del={3}`:

```md
[`Dockerfile`](./Dockerfile "source {3}")
[`actions.ts`](./.cloudflare/ci/actions.ts#symbol=buildImage "source 'docker build'")
```

Missing files, symbols, keys, line ranges, and highlighted text fail the build.
If the source changes and a snippet no longer matches, the build fails instead of
publishing stale docs. Shell commands and example output can remain ordinary
fences; executable code and configuration should link to their source.

Write each example README as a walkthrough for adding the feature to an existing
project. Embed the files a reader creates or changes, in order, and skip fixture
noise. See
[Build and publish a container image](../../examples/custom-container-image).

For a real example, see the [exported action recipe](../../examples/exported-actions).
README edits and included source edits refresh the development site. Internal doc
links resolve to site pages; links to implementation files lead to GitHub.
