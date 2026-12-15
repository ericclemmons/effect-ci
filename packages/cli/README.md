# CLI

`effect-ci` discovers and runs a project's CI workflow where you invoke it: a
laptop, an agent sandbox, or your host's container. `effect-ci push` runs a commit
on your host. Run `effect-ci --help` for execution and planning commands.

```sh
pnpm add -D effect-ci@latest                       # CLI + SDK (import * as CI from "effect-ci")
pnpm exec effect-ci login https://<your-host>      # sign in (Cloudflare Access); plain git signs in too
pnpm exec effect-ci push                           # or: git push cloudflare <branch>
```

## Remote host and authentication

The host is the first of: `EFFECT_CI_REMOTE_URL` (shell, `.env`, `.env.local`), a
private remote profile, the project's OIDC enrollment, and the host saved by
`effect-ci login` in `~/.config/effect-ci/config.json`. `effect-ci login [url]`
runs `cf access login` (or `cloudflared access login` when `cf` isn't installed)
and checks the host. Later commands read the session with `cf access token`.
Agents skip the browser with an Access service token: set `CF_ACCESS_CLIENT_ID`
and `CF_ACCESS_CLIENT_SECRET`.

## Commands

| Command | Result |
| --- | --- |
| `effect-ci setup [--name <worker>]` | Deploy or update your Effect CI host on Cloudflare (after `cf auth login`). See [self-hosting](../../apps/effect-ci/SELF-HOST.md). |
| `effect-ci setup --plan` | Preview the host's infrastructure changes. |
| `effect-ci login [url]` | Sign in to your host's Cloudflare Access app (`cf access login`), remember the host, and make it Git's credential helper for the host. |
| `effect-ci push [--to <git remote>]` | Push `HEAD` to Cloudflare Artifacts and follow its CI run. On the default branch, the branch moves only once the commit passed (see [Protected main](#protected-main)). |
| `effect-ci merge [--squash] [-m <message>] [--into <branch>]` | Land the current branch on the default branch (or `--into`) once it passed: a fast-forward, or with `--squash` one new commit. Main runs its own checks; each check replays from a signed receipt when its inputs already passed. |
| `effect-ci list` | Runnable project goals. |
| `effect-ci plan test build --format=mermaid` | Dependency graph; no execution. |
| `effect-ci plan test build --format=dot` | Graphviz DOT graph; no execution. |
| `effect-ci run test build` | Execute here, working-tree edits included. |
| `effect-ci doctor` | Check host access without starting a run. |
| `effect-ci oidc -- <command>` | Run a child with temporary deployment credentials. |
| `effect-ci --env-file path/to/.env push` | Load host settings from a file for `push`, `merge`, `doctor` or `oidc`. |
| `effect-ci --workflow path/to/workflow.ts run [target]` | Use a workflow file (or package directory) instead of discovery. |
| `effect-ci --version [-v]` | Print the running version; `-v` also shows which install runs. |

`AI_AGENT=demo` selects agent-friendly JSON. `--format=text|json` overrides detection;
`plan` also supports `--format=mermaid|dot`.

## Push to your host

Your host is the Git remote. `effect-ci push` adds `cloudflare` →
`https://<host>/git/<repo>.git` on first use and runs `git push` to it. Plain Git
works the same after `effect-ci login`:

```console
$ effect-ci login https://<host>
git now signs in to https://<host> with effect-ci (credential.https://<host>.helper)
$ git clone https://<host>/git/my-app.git && cd my-app
$ git push origin my-branch
remote: effect-ci: my-branch 5df4365: run https://<host>/runs/artifacts-my-app-5df4365…
remote: effect-ci: ✓ my-branch 5df4365: checks passed
 * [new branch]      my-branch -> my-branch
```

Login (and `effect-ci push`, if it's missing) adds this to `~/.gitconfig`:

```ini
[credential "https://<host>"]
	helper =
	helper = !'/path/to/node' '/path/to/effect-ci' git-credential
```

The empty entry keeps other helpers (a keychain) away from the host. Git asks
`effect-ci git-credential get` for each push and sends the answer as HTTP Basic:

```console
$ printf 'protocol=https\nhost=<host>\n\n' | effect-ci git-credential get
username=effect-ci
password=eyJhbGciOiJSUzI1NiIs…        # your Access JWT for the host (cf access token)
password_expiry_utc=1796893591
```

| Signed in with | Password |
| --- | --- |
| `effect-ci login` (browser) | The Access session's JWT; an expired one runs `cf access login` again. |
| `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` | The JWT Access issues for the service token. |
| `CF_ACCESS_TOKEN` | That JWT. |
| `EFFECT_CI_REMOTE_TOKEN` | The host API token. |

`store` and `erase` do nothing: the Access session owns the token. An expired
session opens a browser login only from a terminal, never in CI. The host checks
the JWT's signature, its issuer (your Access team, pinned at setup), and that its
audience is the host's Access app
([git-auth.ts](../../apps/effect-ci/src/git-auth.ts#symbol=verifyGitSignIn "source")).

The host keeps
the repository in its own Cloudflare Artifacts namespace and mints storage tokens
itself; you never hold one. Each pushed commit's run streams back as `remote:`
lines, and the push waits for it.

The repository's default branch is protected, and pushes to it wait in line
instead of racing. The host keeps one merge queue per repository and branch. Your
commit is parked on `refs/effect-ci/candidates/<sha>` and stacked on the commits
ahead of it. When you built on an older main, the host rebases your commit itself.
Each stacked commit gets its own run: checks replay from receipts, and steps
without one (a deploy) run. The queue then lands the commits in order with a
compare-and-swap. Your `git push` waits and says `ok` once your change is on main.
When main got a rebased commit, the host prints that commit's sha:

```console
$ git push cloudflare main          # 8 agents at once; this one was 6th in line
remote: effect-ci: queued for main: 5 ahead of ec4ddec
remote: effect-ci: rebased ec4ddec onto 0080a97 (the queue ahead) as 4a40242; checking it
remote: effect-ci: ✓ main → 4a40242
remote: effect-ci: ec4ddec landed as 4a40242fad8e5fd783908a9a63e39a2c8f6adbc5; git fetch to see it
   f97332d..ec4ddec  main -> main
```

A commit that fails leaves the line, and the commits behind it are rebuilt
without it. The host merges per file, not per line: a file that you and a commit
ahead of you both changed waits until that commit lands (or fails), then is
refused only when it conflicts with the branch itself. Git reports why:

```console
remote: effect-ci: ✖ queue race: broken on purpose (1.03754ms)
remote: effect-ci: ✗ main was not updated: 4f4e1e6 did not pass
 ! [remote rejected] main -> main (checks failed (https://<host>/runs/artifacts-gate-demo-4f4e1e6…))

remote: effect-ci: waiting: README.md conflicts with the queue ahead; deciding when it lands
 ! [remote rejected] main -> main (conflicts with main (4a13e5b) in README.md; fetch, rebase and push again)
```

`effect-ci merge` lands the current branch on the default branch the same way:
a fast-forward, or with `--squash` one new commit with the branch's files.

[Merge queue](../../apps/effect-ci/src/merge-queue.ts#symbol=BranchQueue "source")
[Git endpoint](../../apps/effect-ci/src/git-endpoint.ts#symbol=gitEndpoint "source")

## Approvals

When a pushed run reaches `approval.request(…)`, the host waits for the answer
and the push keeps following the run. The host prints the request on the push
(plain `git push` too). `effect-ci push` and `effect-ci merge` then ask in the
terminal, while Git keeps running:

```console
$ effect-ci push
remote: effect-ci: release 99e6ae4: run https://<host>/runs/artifacts-my-app-99e6ae4…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://<host>/runs/artifacts-my-app-99e6ae4…
remote: effect-ci:   Answer: POST {"decision":"approved"} or {"decision":"rejected"} to https://<host>/runs/artifacts-my-app-99e6ae4…/approvals/deploy-request
Ship it? [approve=y / reject=n / leave waiting=Enter] y
  Approved.
remote: effect-ci: ✓ release 99e6ae4: checks passed
```

`y` and `n` POST the decision to the host with the push's own sign-in. Enter
leaves the run waiting. If someone answers elsewhere, the question goes away
when the run ends. Without a terminal, the push prints the request and keeps following.
With `--format=json`, it writes the request to stderr and adds `approvals` to
the result. The exit code is the run's: a rejected run fails the push.

Answer from anywhere signed in to the host, for example with your Access session:

```console
$ curl -X POST https://<host>/runs/artifacts-my-app-99e6ae4…/approvals/deploy-request \
    -H "cf-access-token: $(cf access token https://<host>)" \
    -H 'content-type: application/json' -d '{"decision":"approved"}'
```

[Push approvals](src/approvals.ts#symbol=answerPushApproval "source")

A local `effect-ci run` asks the same question. A local run cannot wait, so
Enter rejects:

```console
$ effect-ci run deploy

⏸ Approval requested: Ship it?
  Lint and build passed.
Ship it? [approve=y / reject=n or Enter] n
Error [CI_APPROVAL_REJECTED]: deploy was rejected
```

Parallel steps ask one at a time. `EFFECT_CI_APPROVAL_<STEP>` and
`EFFECT_CI_APPROVAL` answer first. Without a terminal (agent or `--format=json`
output, CI, piped stdin or stdout), the run fails instead:

```console
$ effect-ci run deploy < /dev/null
Error [CI_APPROVAL_UNAVAILABLE]: No approval handler is available for deploy (set EFFECT_CI_APPROVAL_DEPLOY=true to approve it)
```

[Terminal prompt](src/approvals.ts#symbol=promptApproval "source")

## Local events

`effect-ci run` and `effect-ci plan` supply a `workflow_dispatch` event with
`event.source.kind === "local"` and `event.source.path` pointing to the project
root. This includes uncommitted changes. No event file, branch or commit is
required. A custom runner can supply its own source or event.

Under GitHub Actions, the CLI passes the matching `GITHUB_EVENT_NAME` and the
parsed `GITHUB_EVENT_PATH` payload (up to 4 MiB) to the workflow. For a PR, read
the number and activity from `event.payload` after checking its shape. Missing
or invalid JSON leaves the payload absent. A local dispatch does not grant a
reviewer’s approval.

[Node workflow](../../examples/node-npm/.agents/ci.ts#symbol=workflow "source")

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `EFFECT_CI_REMOTE_URL` | | Host URL; overrides profiles and `effect-ci login`. `--env-file` also accepts `EFFECT_CI_PUBLIC_URL`, the host's own setting. |
| `EFFECT_CI_CONFIG` | `~/.config/effect-ci/config.json` | Where `effect-ci login` saves the host. |
| `EFFECT_CI_REMOTE_PROFILE` | `~/.config/effect-ci/remotes.json` | Private remote profiles. |
| `EFFECT_CI_NO_LOCAL` | | `1` keeps a global `effect-ci` instead of the project's installed one (same as `--no-local`). |
| `EFFECT_CI_REVISION` | `GITHUB_SHA` | Commit a local run reports as its source revision. |
| `EFFECT_CI_ENV` | None | Comma-separated names the local host reserves for [CI.env](../ci/SECRET.md#cienv). Supply their values separately in the CLI environment. |
| `EFFECT_CI_BASE_REVISION` | the event's base | Commit a local run compares against for `source.changes()`, for example `HEAD~1`. |

## Plan visualizations

`effect-ci plan` points out `CI.step(...)` definitions inside a workflow
callback in the selected file. Define the step once at module scope and
yield it by name. The hint goes to stderr so the graph or JSON on stdout
stays usable. It checks direct SDK imports (including aliases), not calls
hidden in other modules. The hint does not prevent a run.

[A workflow with a named check](../../examples/exported-actions/.agents/ci.ts "source")

Plan the existing workflow without changing its definition or executing commands:

```sh
effect-ci plan --format=mermaid
effect-ci plan --format=dot > plan.dot
dot -Tsvg plan.dot > plan.svg
```

Rendering DOT as SVG requires Graphviz. DOT labels dependency, ordering (`after`),
and rollback edges separately. Mermaid uses solid dependency arrows, dotted
ordering arrows, and labeled rollback arrows. Both formats retain optional and
conditional labels. Plans include discovered relationships; runtime branches may
reveal more during execution.

## Project discovery

`effect-ci` looks for `.agents/ci.ts` in the current directory, then in each
parent. Its default export is the workflow; its other exports are actions you
can run by name. Put helper modules anywhere you like and import them. No other
layout is required:

```text
.agents/
  ci.ts           # entry: export default CI.workflow(...)
  ci/actions.ts   # optional helpers, imported by ci.ts
```

`.agents/ci.mts`, `.js` and `.mjs` work too. Projects on the older layout keep
working: in a directory without `.agents/ci.*`, `effect-ci` uses
`.cloudflare/ci/workflow.ts`, then `.cloudflare/ci/ci.ts` (and their `.mts`,
`.js` and `.mjs` forms). When a directory has both, `.agents/ci.ts` wins. The
nearest directory with any of these files wins over its parents.

Without a workflow, every `package.json` script is an action. In Vite+ projects,
tasks under `run.tasks` in `vite.config.ts` are actions too. Install the project's
dependencies first so the CLI can use its Vite+ config loader. Vite+ owns task
dependencies and caching; Effect CI runs config tasks with `vp run <name>`.
Plans show same-package prerequisites declared with `dependsOn: ["build", "lint"]`,
including transitive prerequisites and package scripts. Cross-package dependencies
(`package#task` and `{ task, from }`) remain inside Vite+ and are not expanded in
Effect CI plans.
A name cannot appear in both package scripts and Vite+ tasks.

When `vp` is installed, every script runs with `vp run --cache <name>`, both in
discovered projects and through `workspace.exec("pnpm <name>")` (or npm, Yarn, Bun).
Vite+ traces the files a script reads and writes, so it is cached without input
or output lists. A deploy whose build output is unchanged is skipped too. To opt
a script out, define it as a Vite+ task with `cache: false` in `vite.config.ts`, or pass `--force`. Cached scripts get a clean environment:
`PATH`, `HOME`, `CI`, `*_TOKEN` and similar pass through. When a cached run read no
project files, because Vite+ could not trace it (TypeScript 7.0's `tsc` on macOS),
Effect CI runs the script without the cache, so a hit can't hide changes, and warns.
Once the tool is traced, as TypeScript 7.1 is, run `vp cache clean` once so the
script is cached again: Vite+ can't drop a single task's cached run.
The project's own `vp` in `node_modules/.bin` runs before a global one.
A traced command can't start another trace (fspy can't nest one), so an
`effect-ci` started by a cached command runs its commands uncached; `-v` prints
`cache skipped: already inside a traced command`. A cached command whose own
script starts a cached `vp run` fails inside the trace on Vite+ 1.9 and earlier
(`os error 22`), so Effect CI warns and runs it again uncached; give such a
command `{ cache: false }` to skip the first attempt.
Without `vp`, and in runner workspaces, scripts run with the package manager.
Discovered projects install with the manager named by `packageManager`, else by
the lockfile.

Auto-discovered projects require an action name: `effect-ci run build`.
Bare `effect-ci run` fails before initialization or execution. `list` and `plan`
work without a name. The first named local run creates an empty
`.agents/ci.ts` marker; help, list, and plan do not write it. An authored
workflow takes precedence and retains its default workflow. Export actions to
make them CLI goals; keep private prerequisites unexported.

The package is unpublished. Install this repository's dependencies and add its
`node_modules/.bin` to `PATH`. The executable is `effect-ci`.

[CLI entrypoint](./src/effect-ci.ts "source")

## Run here, push to the host

`effect-ci run` always runs where you invoke it, with the same commands and the
same Vite+ caches: a laptop, an agent sandbox, or the host's container, where the
host runs it for each pushed commit. To validate a commit on the host, push it with
`effect-ci push`; nothing else runs work remotely.

Only a trusted runner signs evidence that lets a later run skip a check: the host
for its own runs, or a GitHub Actions job with `id-token: write` holding
`EFFECT_CI_CHECK_PRIVATE_KEY`. A run on a developer's or agent's machine never
signs or submits evidence, so it cannot make the host skip a check.

The removed `run` flags fail with a hint:

```console
$ effect-ci run build --remote
Error [CI_USAGE_ERROR]: --remote was removed: `effect-ci push` runs the commit on your host
$ effect-ci run build --local
Error [CI_USAGE_ERROR]: --local was removed: `effect-ci run` always runs where you invoke it
```

`--rerun-from` is gone too, and `--env-file` works only for the host commands:
`push`, `merge`, `doctor` and `oidc`.

[Hosted project execution](../../apps/effect-ci/src/standalone-program.ts#symbol=standaloneProgram "source")

## OIDC deployment

Run `effect-ci oidc --service https://your-hosted-ci-origin` once from a repository with
a GitHub remote. Authenticate through the hosted app's Cloudflare Access policy;
the command reuses configured Access credentials or the `cloudflared` session.
Established setups can use the existing `EFFECT_CI_REMOTE_TOKEN` too. `--env-file`
loads these settings as it does for `effect-ci push`.

The GitHub App must be installed on the repository. Successful enrollment writes
`.cloudflare/ci/oidc.json` with the service origin and repository name. Commit that
file; it contains no credentials. Repeating enrollment is safe.

Enrollment does not change where `effect-ci run` runs: it still runs here.

In CI, use `effect-ci oidc -- pnpm exec wrangler deploy` or
`effect-ci oidc -- pnpm exec cf deploy`. The command uses GitHub Actions OIDC (with
`id-token: write`) or a short-lived identity supplied by the hosted effect-ci runner.
It exports Cloudflare credentials only to the child command and revokes them when
the command exits. Deployment failures retain their exit code. `--scopes` requests
an explicit subset of the operator's permissions; it defaults to `workers:edit`.

The hosted operator controls Cloudflare account and permissions. Creating a new
Worker requires an account-scoped Workers Scripts Write policy, configured once
in the shared app. Project enrollment cannot grant itself arbitrary permissions.

[OIDC command](./src/oidc.ts#symbol=runOidc "source")

[Hosted service configuration](../../apps/effect-ci/README.md#unified-cli-and-workload-identity)


## Identity for the host

`effect-ci doctor` and `effect-ci push` choose identity automatically: local users
reuse their Cloudflare Access session (`effect-ci login`), agents an Access service
token. `effect-ci doctor` and `effect-ci oidc` in GitHub Actions or a hosted run use
that execution platform's identity, with fresh tokens for each request.

[Remote authentication](./src/workload-auth.ts "source")

Authored workflows can import `@effect-ci/ci`, its subpaths, and `effect`
from the CLI runtime. Local and hosted entrypoints use the same SDK instance;
no unpublished SDK dependency or local path link is needed in the app manifest.
