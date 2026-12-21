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

The homepage is a landing page (`mode: "custom"`: full width, no sidebar), with the
docs behind it. It shows rather than tells, with one terminal and one timeline everywhere:
`Term.astro` is the terminal pane (line kinds, an optional timestamp gutter, highlights),
`Terminal.astro` the dark window of one pane or two split 50/50 (Effect CI left), and
`Timeline.astro` the time-axis header over compact lanes. One clock (`engine.ts`) replays
them all: lines print at their time, the running line is highlighted on each side, then
the result line once that side is done, and timeline segments fill in. Every proof replays
each time it scrolls into view (`play.client.ts`); the case-study replay (`RunReplay.astro`)
drives the same pane and timeline header from its own scrubber. Code examples are an IDE
window, two editor tabs over the terminal (`Ide.astro`; one scroll container per editor,
the taller one scrolls at the shorter one's height). Approvals are tabs, one per channel
(`Approvals.astro`), the agent loop is a chat beside its terminal (`AgentLoop.astro`).
Effect CI output is the CLI's real output, trimmed. Each headline ends with a muted
"Docs →". Icons are the same everywhere: ▸ ran, ⚡ cached by Vite+, ↺ reused from a
host-signed receipt. Brand accent is Cloudflare orange against gray; no red/green or
blue/green pairs.
"Real world" closes with the paired-run replay and the Effect-TS/effect case study. Brand
accent is Cloudflare orange; no red/green pairs.

The sections live in [`src/components/landing/`](./src/components/landing/LandingBody.astro).

Getting started → Install renders the root README's setup instructions at `/install/`.

Under "Real world", the homepage replays one real run of each scenario (a commit on a branch, then
each GitHub merge button) at real speed: GitHub's own job log beside what
`effect-ci push` printed, each line at the moment it appeared. Above them, "Effect
CI vs GitHub" breaks both runs into the same steps (push, start, setup, install,
checks, report), each with its real duration and the reason for it, read from that
side's log or naming the mechanism (workspace snapshot, check reuse by tree).
Opening a step shows the lines each side printed during it. "How it works" and
"Why Effect CI?" show example files and captured terminal output in tabs. The data is `src/run-replay.json`, written by `replay.py` in the
benchmark evidence (`effect-ci-native-comparison-evidence/paired`), which picks
the paired sample closest to the medians. The page is rendered finished; the
browser replays the selected tab when it scrolls into view.

[Run replay](./src/components/RunReplay.astro "source")

The hero's "merges verified before they land" number comes from `src/effect-week.json`,
written by the effect-replay case study's `scripts/effect-week.ts`; its README says what is
measured and what is predicted.

`/examples/supersede-by-inputs/` ends with "The next push", which compares what
happens when a new push lands while CI runs. GitHub's column is Effect-TS/effect's
measured week of `Check` runs, copied from the effect-replay data into
`examples/supersede-by-inputs/data/github-week.json`. Effect CI's column is its
behavior on the same pushes, which the example's real terminal output above it
shows. It shows no estimated Effect CI numbers.

[The next push](./src/components/SupersedeVsGitHub.astro "source")

`/examples/features/` (`examples/FEATURES.md`) is next to About. The comparison
groups common GitHub Actions tasks by goal. Add a recipe link, a description
and four environment cells to `examples/COVERAGE.md` for execution evidence.
For Features, also add the two answers to `comparisons` in `src/compatibility.mjs`,
using the recipe directory and optional guide fragment as the key. The build
requires both a standalone GitHub Actions workflow and `.agents/ci.ts`.
New recipes appear in Examples by default. Put API demonstrations in Reference
and composition or performance guides in Why Effect CI via `src/repository.mjs`.

Expand a task to see both implementations and the evidence for each host. The
commit link and UTC capture time identify the evidence. The browser makes no
GitHub or readiness API requests, and the matrix works without JavaScript.

The Documentation GitHub workflow runs after the main recipe, monorepo, OIDC or
parallel-recipe workflow completes, including failed runs. It also runs after the
host redeploy that `publish.yml` dispatches once a release is on npm: the host runs
the CLI version at its commit, so only that deploy runs the CLI main's push
released. It uses its read-only
GitHub token to paginate and deduplicate checks for that exact commit, excluding
its own documentation jobs. It waits up to 30 minutes for remaining checks. A
newer main commit, incomplete results or an API error prevents publication and
leaves the existing site in place. Completed failures still publish red results.
The existing Cloudflare authentication action obtains and revokes a short-lived
OIDC deployment token after the static build passes.

Green means the mapped check passed; red means a recorded failure, timeout
or required action. Missing, skipped, cancelled and neutral checks show a gray
em dash (—), because they do not establish success or failure. Inapplicable
hosts are omitted. Local Cloudflare runtime checks count as Effect CI (local).
Hosted counts only recipe runs on the Effect CI
host (`/hosted.json`, below), not GitHub checks. The page does not infer readiness
from historical coverage ticks. Each snapshot reports evidence for one commit, not
whether a recipe is supported. Checks labeled `GitHub Actions / <recipe>` do not
establish Cloudflare execution, even when the Effect CI App publishes them.

The walkthrough comes from
`examples/demo/README.md` at `/walkthrough/`; `/examples/demo/` remains a compatibility route.
Getting started and Examples both link to the walkthrough.

Reference contains the SDK overview, CLI, and `CI.*` APIs. API groups come from the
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
Effect CI host for Hosted results (`/hosted.json`), builds and deploys to the
personal account. It needs the repository variable `EFFECT_CI_REMOTE_URL` and the
secrets `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (an Access service token
for the host, which it also pushes with) and `DOCS_CLOUDFLARE_API_TOKEN` (deploys
`effect-ci-docs`). Other builds reuse the last published snapshots.

Hosted evidence comes from the host, not from GitHub checks: main's tree is
pushed once to the host's Git endpoint, and each recipe runs from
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

In a recipe README, write `[Workflow](./.agents/ci.ts "source")` to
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
[`actions.ts`](./.agents/ci/actions.ts#symbol=buildImage "source 'docker build'")
```

Missing files, symbols, keys, line ranges, and highlighted text fail the build.
If the source changes and a snippet no longer matches, the build fails instead of
publishing stale docs. Shell commands and example output can remain ordinary
fences; executable code and configuration should link to their source.

Write each example README as a walkthrough for adding the feature to an existing
project. Embed the files a reader creates or changes, in order, and skip fixture
noise. See
[Give one workflow its own Dockerfile](../../examples/customize-container).

For a real example, see the [exported action recipe](../../examples/exported-actions).
README edits and included source edits refresh the development site. Internal doc
links resolve to site pages; links to implementation files lead to GitHub.
