# CLI

`ci` runs your project's checks where you are: a laptop, an agent
sandbox, or your host's container. Install it globally once, and add it to each
project so the project pins its version:

```sh
npm i -g cf effect-ci
```

```sh
npm i -D effect-ci
```

The package installs two names for the same binary, `ci` and `effect-ci`. A
global `ci` runs the project's own installed version.

## Run your project's checks

No workflow needed. Every `package.json` script is an action, and so is every
Vite+ task under `run.tasks` in `vite.config.ts`. Here is the Vite+ React
Cloudflare template, unchanged:

```console
$ ci list
Workflow: walkthrough
Run commands:
  ci run build
  ci run dev
  ci run lint
  ci run preview
```

Run the checks you want. Effect CI installs once, then runs them side by side.
The first line says what the commands run on. Each command gets a header, each
output line names its step as it arrives, and each step ends with its result and
time (trimmed here). `ci push` says it of your host's machine too:

```console
$ ci run lint build
on Node.js 24.20.0 · macOS arm64 · 10 CPUs · 16 GB
▸ install  $ pnpm install --frozen-lockfile
  install │ Lockfile is up to date, resolution step is skipped
✓ install
▸ lint  $ pnpm run lint
▸ build  $ pnpm run build
  build   │ $ vp build ○ cache miss: 'src/port.ts' modified, executing
  lint    │ $ vp lint src ○ cache miss: 'src/port.ts' modified, executing
  build   │ ✓ 4 modules transformed.
  lint    │ Found 0 warnings and 0 errors.
✓ build
✓ lint

✓ passed in 2.1 s                                                          ran 3

  install   0.1 s        █  always runs: checks installed packages
  lint      0.4 s               ████  src/port.ts changed
  build     0.9 s               █████████  ← longest  src/port.ts changed

ci profile · every call
```

It ends with what ran, when, and why, when there is room: `src/port.ts changed`. Each reused step has a line with ⚡. [`ci profile`](#reference) shows every call.

`--log=grouped` prints one step at a time instead, holding the others' lines
until it ends. A step reused from an earlier run prints `⚡ <step>  reused`; a
failed one `× <step>  <time>  failed`.

<details>
<summary>What an agent gets: <code>ci run --format=json</code></summary>

```json
{
  "schemaVersion": 2,
  "ok": true,
  "command": "run",
  "workflow": "my-app",
  "run": { "id": "r-89147173", "where": "local" },
  "ciMs": 3873,
  "longest": "build",
  "reused": ["install", "lint"],
  "steps": [
    { "id": "install", "status": "reused", "why": { "reason": "inputs-unchanged" } },
    { "id": "lint", "status": "reused", "why": { "reason": "inputs-unchanged" } },
    { "id": "test", "status": "ran", "durationMs": 963,
      "why": { "reason": "inputs-changed", "files": ["src/b.ts"], "fileCount": 1 },
      "timeMs": { "exec": 951, "effectCi": 9, "notCovered": 3 } },
    { "id": "build", "status": "ran", "durationMs": 1448,
      "why": { "reason": "dependency-ran", "step": "test" },
      "timeMs": { "exec": 1426, "effectCi": 15, "notCovered": 7 } }
  ],
  "more": "ci profile r-89147173 --format=json"
}
```

- `status`: `ran`, `failed`, `cancelled`, `skipped`, `waiting` for an approval, or on a host `running`. A host's `running` and `waiting` have `durationMs` until the command ended. A failed one with `rejected` got a no to its approval. A reused step says why too:
  `{ "id": "build", "status": "reused", "commit": "7ffcb8d…", "why": { "reason": "inputs-unchanged" } }`. `commit` is the one it ran on, on a host.
  Other reasons for it: `same-commit`, `commit-id-only`, `previously-approved`.
  No `steps` at all: the host didn't say what its checks did.
- `checkout`: the step only checked the code out. It isn't among the steps that `ran` in the summary, and never the `longest`, however long it took.
- `image`: no step of the project's. The host built the project's own image (`CI.image`) first, and `ci profile` has its stages in `calls`.
- `why.reason` is what the reuse decision found first:
  `inputs-changed` (`files`: at most three, the deciding one first; `fileCount`: all of them, once the step passed),
  `dependency-ran` (`step` gave it another value), `setting-changed` (`name`), `first-run`, `failed-before`,
  `superseded` (a newer commit stopped its last run, on commit `name`),
  `not-reusable` (`name`: why its last pass doesn't count), `always` (`name`: what for, where effect-ci runs it itself), `forced`, `waits-for` (it didn't run),
  `asks-approval` (a host starts a step with an approval each time, to ask), `no-earlier-pass` (a host knows of no pass this check may reuse),
  or `replaced` (a newer commit's run cancelled it). Without a `why`, nothing recorded one.
- `timeMs` is where a step's time went: its commands (`exec`), effect-ci's own work for it (`effectCi`: comparing and recording what it read), and what no call covers (`notCovered`). On a host: `waiting` for a free Container, `machine` (its start, checkout and install), `exec`.
- `ci push` and `ci merge` give the same, with `branch`, `revision`, the run's `url`, `containers`, and two totals that are never one
  sum: `pushMs` until the host had the code, `ciMs` from then. `run.earlier`: nothing ran, that run answered (`run.why`, such as `already passed on feature`, or `only the commit id changed` since `run.commit`). `run.superseded`: its checks were left to a newer commit. `notes`: what the host said about the push. `last`: its run waits for a person, and how to go on.
- A failed run has `error`, with the command, its exit code and the end of its output.
- `more` prints the same with every call and its time. A command has its `script`: the `text` and `file` of the `package.json` script it runs, and `parts`,
  the commands in it joined by `&&`, `||` or `;`, as they are written there. A part has `startMs` and `endMs` when its process was seen: not one the shell runs itself (`cd`),
  that took a few milliseconds, or that never started. A script with a pipe, a subshell or a loop has no `parts`.

</details>

When `vp` is installed, each script runs as `vp run --cache <script>`. Vite+
traces the files a script reads, so there are no input or output lists to write.
While nothing a step read has changed, the next run starts nothing for it:

```console
$ ci run lint build
…
✓ passed in 0.5 s                                                      reused 2

  ⚡ lint   reused: inputs unchanged
  ⚡ build  reused: inputs unchanged

ci profile · every call
```

When something did change, the step runs, and Vite+ still replays its unchanged tasks.

Effect CI keeps its own records under `.effect-ci/cache/node_modules`, which
Vitest, oxlint, tsc and Vite+ never scan, so they never count as a task's input.

A script that starts several Vite+ tasks says how many of them were reused:
`1 of 2 tasks reused`.

This is only on your machine: a host and other CIs never use these records. A
variable set for the first time isn't noticed; `--force` runs everything again.

<details>
<summary>Caching edge cases</summary>

- Opt a script out of the cache with a Vite+ task that sets `cache: false` in
  `vite.config.ts`.
- Vite+ doesn't see files outside the workspace: a script that reads one is
  reused after it changes.
- A script with a task that sets `cache: false`, or a pattern such as `MY_*` in
  its `env`, runs every time.
- Cached scripts get a clean environment. `PATH`, `HOME`, `CI`, `*_TOKEN` and
  similar pass through.
- When Vite+ can't trace a tool (TypeScript 7.0's `tsc` on macOS), the run
  read no files, so Effect CI runs the script uncached and warns. After you
  upgrade to a traced tool (TypeScript 7.1), run `vp cache clean` once.
- A traced command can't start another trace. An `effect-ci` started by a
  cached command runs its commands uncached; `-v` prints
  `cache skipped: already inside a traced command`.
- Vite+ 1.9 and earlier can't trace a cached task started inside another
  command. A script that only starts tasks (`"lint": "vpr lint:source"`, or
  several joined by `&&`) runs those tasks directly, cached. Any other script
  that nests one runs uncached, and says why in one line (in `--format=json`
  too):

  ```console
  [mixed] pnpm mixed: not cached: its script starts a cached Vite+ task inside another command, which Vite+ 1.8.0 can't trace (1.10 can); call the task directly, as `vpr lint:source`
  ```
  On Vite+ 1.10 and later the same script is traced and cached whole: its steps
  replay as `⚡ cached`.
- Without `vp`, scripts run with the package manager named by `packageManager`,
  else by the lockfile.

</details>

## Run one check

```console
$ ci run lint
$ vp lint ⚡ cached
…
✓ passed in 1.1 s                                               ran 1 · reused 1

  ⚡ lint  reused: inputs unchanged
  install  0.1 s             ███  always runs: checks installed packages
```

A run without a name runs your workflow's default export. A project without a
workflow has none, so it asks for a step:

```console
$ ci run
Error [CI_STEP_REQUIRED]: Choose a step: ci run <step>. Use ci list to see available steps.
```

Add a workflow in `.agents/ci.ts` when you need your own steps, order or
conditions: see
[CI.on](../ci/WORKFLOW.md).

## Plan without running

`ci plan` resolves the same graph. It runs no command and makes no [`fetch` of a step](../ci/STEP.md#runtime-context):

```console
$ ci plan lint build

CI plan: walkthrough/lint+build
Environment: development

○ checkout
○ install depends on checkout
  $ pnpm install --frozen-lockfile
    cwd: …/my-app
○ build depends on install
  $ pnpm run build
    cwd: …/my-app
○ lint depends on install
  $ pnpm run lint
    cwd: …/my-app
```

Without a target, it shows what runs for each event that `CI.on` handles:

```console
$ ci plan

CI plan: my-app
Environment: development

▸ Merge queue
○ install
  $ npm ci
○ build depends on install
  $ npm run build
○ lint depends on install
  $ npm run lint

▸ Push to main
○ install
  $ npm ci
○ build depends on install
  $ npm run build
○ deploy depends on build
  $ npm run deploy

▸ Push to another branch
  same as Merge queue
```

A `CI.when` step is only in the plans of the events it runs for. Agents get the same as `plans`, one per event.
To plan one event, or to draw a graph of another than your branch's push, name it:
`EFFECT_CI_EVENT=push GITHUB_REF=refs/heads/main ci plan`.

`--format=mermaid` prints a Mermaid flowchart, which GitHub and this site render:

```console
$ ci plan lint build --format=mermaid
flowchart LR
  step_checkout["checkout"]
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  step_checkout --> step_install
  step_install --> step_build
  step_install --> step_lint
```

```mermaid
flowchart LR
  step_checkout["checkout"]
  step_install["install"]
  step_build["build"]
  step_lint["lint"]
  step_checkout --> step_install
  step_install --> step_build
  step_install --> step_lint
```

`--format=dot` prints Graphviz DOT, which `dot -Tsvg` renders:

```console
$ ci plan lint build --format=dot
digraph "walkthrough/lint+build" {
  "0" [label="checkout"];
  "1" [label="install"];
  "2" [label="build"];
  "3" [label="lint"];
  "0" -> "1" [label="dependency"];
  "1" -> "2" [label="dependency"];
  "1" -> "3" [label="dependency"];
}
```

```dot
digraph "walkthrough/lint+build" {
  "0" [label="checkout"];
  "1" [label="install"];
  "2" [label="build"];
  "3" [label="lint"];
  "0" -> "1" [label="dependency"];
  "1" -> "2" [label="dependency"];
  "1" -> "3" [label="dependency"];
}
```

`--format=json` prints the plan for scripts and agents. Agents get JSON without
the flag.

<details>
<summary><code>ci plan lint build --format=json</code></summary>

```json
{
  "schemaVersion": 1,
  "ok": true,
  "command": "plan",
  "targets": ["lint", "build"],
  "workflow": "walkthrough/lint+build",
  "plan": {
    "workflowId": "walkthrough/lint+build",
    "environment": "development",
    "mode": "plan",
    "nodes": [
      {
        "id": "checkout",
        "after": [],
        "dependencies": [],
        "commands": [],
        "artifacts": [],
        "optional": false,
        "options": {},
        "secrets": [],
        "status": "planned"
      },
      {
        "id": "install",
        "after": [],
        "dependencies": ["checkout"],
        "commands": [{ "command": "pnpm install --frozen-lockfile", "cwd": "…/my-app" }],
        "artifacts": [],
        "optional": false,
        "options": {},
        "secrets": [],
        "status": "planned"
      },
      {
        "id": "build",
        "after": [],
        "dependencies": ["install"],
        "commands": [{ "command": "pnpm run build", "cwd": "…/my-app" }],
        "artifacts": [],
        "optional": false,
        "options": {},
        "secrets": [],
        "status": "planned"
      },
      {
        "id": "lint",
        "after": [],
        "dependencies": ["install"],
        "commands": [{ "command": "pnpm run lint", "cwd": "…/my-app" }],
        "artifacts": [],
        "optional": false,
        "options": {},
        "secrets": [],
        "status": "planned"
      }
    ]
  }
}
```

</details>

Workflows add more edges. Mermaid draws ordering (`after`) as dotted arrows and
rollbacks as labeled arrows; DOT labels each edge `dependency`, `after` or
`rollback`. Optional and conditional steps keep their labels. Steps a workflow
only finds while it runs, such as Turbo's task graph, aren't in the plan.

## Push to your host

Your [Effect CI host](../../apps/effect-ci/SELF-HOST.md) is a Git remote. Sign
in once, then push. The push waits for the run and prints it:

```console
$ ci login https://<host>
git now signs in to https://<host> with effect-ci (credential.https://<host>.helper)
$ ci push
remote: effect-ci: my-branch 5df4365: run https://<host>/runs/artifacts-my-app-5df4365…
remote: effect-ci: ⚡ lint: reused from 7ffcb8d: inputs unchanged
remote: effect-ci: ✓ build: ran, src/port.ts changed
remote: effect-ci: ✓ my-branch 5df4365: checks passed
 * [new branch]      my-branch -> my-branch
```

Push and merge use `origin` when it points at the host. Otherwise `ci setup`
or the first push adds a `cloudflare` remote. After `ci login`, a plain `git push` to the host
runs the same checks, but only `ci push` and `ci merge` in a terminal ask for
[approvals](#approvals).

Where you push decides what a failed check does:

| | When checks run | When one fails |
|---|---|---|
| A branch with a [merge queue](../ci/WORKFLOW.md#merge-queue) | before the push | Git rejects the push |
| `main` without one, or any other branch ([protected](../ci/WORKFLOW.md#protect-a-branch) or not) | after the push: the commit is stored | `git push` still exits 0, `ci push` exits 1 |

There you can press Ctrl-C once the output shows the run: it carries on. A failed one ends with both facts, and the first error of each failed check:

```console
$ git push cloudflare my-branch
…
remote: effect-ci: CI <seconds> · ci profile artifacts-my-app-5df4365…
remote: effect-ci: ✗ my-branch 5df4365: checks failed: test
remote: effect-ci:   test: ✖ greets by name (1.2ms)
remote: effect-ci: my-branch is stored all the same: its checks run after the push
   7ffcb8d..5df4365  my-branch -> my-branch
```

### Land on main

A push to `main` lands at once, rebased if another push landed just before it, and its checks run after it. With `CI.provide(CI.mergeQueue())` in
`ci.ts`, pushes wait in [one queue per branch](../ci/WORKFLOW.md#merge-queue): the host rebases your commit onto those ahead of
it, checks it, and moves `main` only when it passed:

```console
$ git push cloudflare main          # 8 agents at once; this one was 6th in line
remote: effect-ci: queued for main: 5 ahead of ec4ddec
remote: effect-ci: rebased ec4ddec onto 0080a97 (the queue ahead) as 4a40242; checking it
remote: effect-ci: ✓ main → 4a40242 (<seconds>)
remote: effect-ci: ec4ddec landed as 4a40242fad8e5fd783908a9a63e39a2c8f6adbc5; git fetch to see it
   f97332d..ec4ddec  main -> main
```

While a run ahead waits for an approval, every push behind it says so once:

```console
remote: effect-ci: waiting: 404de01 ahead waits for approval at https://<host>/runs/artifacts-my-app-404de01…
```

Pushing a commit that is already in line follows that push instead of queuing it again.

A failing commit, or one that conflicts with the commits ahead, is rejected:

```console
remote: effect-ci: ✗ main 4f4e1e6: checks failed: test
remote: effect-ci:   test: ✖ greets by name (1.2ms)
remote: effect-ci: ✗ main was not updated: 4f4e1e6 did not pass
 ! [remote rejected] main -> main (checks failed (https://<host>/runs/artifacts-gate-demo-4f4e1e6…))

 ! [remote rejected] main -> main (conflicts with main (4a13e5b) in README.md; fetch, rebase and push again)
```

The commits behind it were checked on top of it, so a failure they show may not be theirs. The host checks them
again and says so:

```console
remote: effect-ci: ✗ main 149f63d: checks failed
remote: effect-ci: ed86be5 ahead did not land; checking 149f63d again without it
remote: effect-ci: rebased 149f63d onto b497c3d (main) as f5d8820; checking it
remote: effect-ci: ✓ main 149f63d: checks passed
```

`ci merge` squashes the current branch into one commit and lands it on
the default branch the same way. The branch's checks don't need to pass first;
with a merge queue, as below, main's do. Checks the branch already passed don't run again when the files that land are the branch's. It refuses uncommitted changes. A branch you haven't pushed goes up
with the merge, and its own run streams beside main's:

```console
$ ci merge
Error [CI_BRANCH_DIRTY]: You have uncommitted changes. Commit them, then ci merge.

$ git commit -am "feat: Retitle the page"
$ ci merge
remote: effect-ci: retitle 648c636: run https://<host>/runs/artifacts-app-648c636…
remote: effect-ci: ✓ retitle 648c636: checks passed
remote: effect-ci: queued for main: first in line
remote: effect-ci: checking 3094609 on main (e704650)
remote: effect-ci: main 3094609: run https://<host>/runs/artifacts-queue-app-3094609…
remote: effect-ci: ✓ main 3094609: checks passed
remote: effect-ci: ✓ main → 3094609 (<seconds>)
remote: effect-ci: 3094609 on main: run https://<host>/runs/artifacts-landed-app-3094609…
remote: effect-ci: ✓ 3094609 on main: checks passed
```

A commit that changes nothing your checks read lands with no run:

```console
remote: effect-ci: ⚡ lint: reused from 3094609: inputs unchanged
remote: effect-ci: ⚡ build: reused from 3094609: inputs unchanged
remote: effect-ci: ✓ 7c1f0aa: checks passed (<seconds>): https://<host>/runs/artifacts-queue-app-3094609…
remote: effect-ci: ✓ main → 7c1f0aa (<seconds>)
remote: effect-ci: ✓ 7c1f0aa on main: checks passed (<seconds>)
```

One that passed on its branch says so: `already passed on <branch>`.

Once main moves, the push follows main's own run: deploys happen there, and their
[approvals](#approvals) ask there. A branch run that is still going then keeps
running on the host:

```console
remote: effect-ci: ✓ main → 3094609 (<seconds>)
remote: effect-ci: retitle 648c636: still running; follow it at https://<host>/runs/artifacts-app-648c636…
```

### Look inside a failed check

A failed check says how to get into a machine it failed in:

```console
remote: effect-ci: × build: failed (exit 2)
remote: effect-ci:   look inside: ci ssh build
$ ci ssh build
build of 5df4365 runs again: https://<host>/runs/ssh-…
  src/index.ts:4:7 - error TS2322: Type 'string' is not assignable to type 'number'.
build failed. You're in its machine. It stops 2 minutes after you leave or 10 after you last typed, and an hour after it opened.
bash-5.2$ npx tsc --noEmit
```

An agent runs one command at a time, and gets its output and exit code:

```bash
ci ssh build -- npx tsc --noEmit
```

- **Same commit, alone:** your last push's. When the check passes this time, `ci ssh` says so and exits 0.
- **Nothing in there counts:** no result, no cache, no deploy.
- **No secrets:** `NPM_TOKEN isn't set here`. A check that uses some runs again only with `--yes`, because it uses them again.
- **Never opened:** a check that deploys, has a `HOST_*` secret or waits for an approval.
- **It needs Cloudflare's CLI,** 1.0.0 or later, signed in to the host's account: `npm i -g cf`, then `cf auth login`.

### Approvals

When a run reaches `approval.request(…)`, the push asks in your terminal:

```console
$ ci push
…
remote: effect-ci: ✓ main → 99e6ae4 (<seconds>)
remote: effect-ci: 99e6ae4 on main: run https://<host>/runs/artifacts-my-app-99e6ae4…-main
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://<host>/runs/artifacts-my-app-99e6ae4…-main
Approve? [y/n, Enter to answer later] y
  Approved.
remote: effect-ci: ✓ 99e6ae4 on main: checks passed
```

Ask only on main, or every branch push asks too:

```ts
Push: function* () {
  yield* CI.all([lint, build])
  yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
},
```

Answered elsewhere first, the prompt closes and the push says who it was:

```console
Approve? [y/n, Enter to answer later]
remote: effect-ci: Approved by ada@example.com: Ship it?
```

After a no, the step says it: `× deploy: rejected by ada@example.com`.

Enter leaves the run waiting, and the push keeps following it; main already moved, so
Ctrl-C undoes nothing. Answer it later with `ci approve`, or `ci reject`:

```console
$ ci approve 99e6ae4.3fa92c
Approved: Ship it? for 99e6ae4 on main
99e6ae4 on main: run https://<host>/runs/<run>
…
✓ 99e6ae4 on main: checks passed
```

It uses your sign-in to the host, follows the run to its end, and exits 0 only when the run passed: not when it still waits for another answer.
The push prints the command: the commit, and the one question it answers. So a late yes never
answers another question. `ci approve` alone answers nothing, and lists the command of each question
that `HEAD` waits on.

The link opens the run's page: what it asks, with **Approve** and **Reject**, what ran and why, and then who answered. The
buttons are for a person whose own sign-in Cloudflare Access verified. An agent that passes on a yes with the host's agent
token uses `ci approve`, and the run says so: `Approved by an agent token`.
The question can come to Slack too, with a button to that page ([Set up Slack](../../apps/effect-ci/SELF-HOST.md#set-up-slack)).

Without the CLI, **Open in Cloudflare** on that page leads to the run in Cloudflare's dashboard, on
a phone too: send it the event it waits for, such as `approve-deploy-1f3a9c02`.
No payload approves, `{"decision": "no"}` rejects, and anything else leaves it waiting.
**Terminate** is a no as well: nothing it asked about runs, and `ci push` fails with `deploy was not approved: its run was stopped`.
A stopped run runs nothing more, not even [a rollback](../../examples/rollback-compensation). If a no has something to undo, send `{"decision": "no"}` or use `ci reject`.
`cf` sends the same event, with a sign-in to the Cloudflare account:

```sh
cf workflows instances events send approve-deploy-1f3a9c02 --workflow-name <host> --instance-id <run> --body '{"decision":"yes"}'
```

Without a terminal, as when an agent pushes, the push ends once the run only waits for a person,
also with `ci push` (in GitHub Actions that one follows the run, as the job's result).
Its last lines say what to ask, and the one command that passes on their answer and follows the run:

```console
$ git push
…
remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Lint and build passed.
remote: effect-ci:   Run: https://<host>/runs/<run>
remote: effect-ci: 🤖 99e6ae4 is on main. Its run waits up to 7 days for a person: ask them "Ship it?", and don't answer for them.
remote: effect-ci:    Only after their yes: ci approve 99e6ae4.3fa92c   (their no: ci reject 99e6ae4.3fa92c)
```

Main doesn't ask again while nothing changed: the same question, already approved,
and the same files, image and secrets as when the step last ran. A run you start by hand always asks.

A local `ci run` asks `Approve? [y/N]`. It can't wait, so Enter rejects.
Without a terminal it fails unless a variable answers. Each approval's id is
its title: `CI.approval({ title: "Ship it?" })` is `SHIP_IT`, answered by
`EFFECT_CI_APPROVAL_SHIP_IT`. The step's variable (`EFFECT_CI_APPROVAL_DEPLOY`)
still answers it, and `EFFECT_CI_APPROVAL` answers every approval:

```console
$ ci run < /dev/null
Error [CI_APPROVAL_UNAVAILABLE]: deploy waits for approval: Ship it?
  Lint and build passed.
🤖 To approve, rerun with EFFECT_CI_APPROVAL_SHIP_IT=approved ci run, or EFFECT_CI_APPROVAL=approved for every step
```

Agents get the same in JSON, with the steps that passed before it stopped:

```json
{
  "schemaVersion": 2,
  "ok": false,
  "command": "run",
  "error": {
    "code": "CI_APPROVAL_UNAVAILABLE",
    "message": "deploy waits for approval: Ship it?\n  Lint and build passed.\n🤖 To approve, rerun with EFFECT_CI_APPROVAL_SHIP_IT=approved ci run, or EFFECT_CI_APPROVAL=approved for every step",
    "details": {
      "decision": "unavailable",
      "stepId": "deploy",
      "approval": { "id": "SHIP_IT", "title": "Ship it?", "environment": "EFFECT_CI_APPROVAL_SHIP_IT" }
    }
  },
  "workflow": "notifications",
  "reused": ["lint", "build"],
  "steps": [{ "id": "lint", "status": "reused", … }, { "id": "build", "status": "reused", … }, { "id": "deploy", "status": "waiting", … }],
  …
}
```

A workflow with notifiers also gets signed one-tap links while it waits: the
terminal or the first link to answer wins. Set `EFFECT_CI_APPROVAL_URL` to a
tunnel to `127.0.0.1:8790` (`EFFECT_CI_APPROVAL_PORT` picks another port) so
another device can reach them; then a run without a terminal waits for a link instead of
failing:

```console
$ EFFECT_CI_APPROVAL_URL=https://<name>.trycloudflare.com ci run < /dev/null
⏸ Ship it? waits for your answer from a notification
```

[Notifiers that show the links as buttons](../ci/NOTIFIER.md)

An approval with a `command` runs it in your terminal when you approve, so
another system's 2FA prompt appears there
([npm example](../../examples/npm-publish)). Without a terminal it prints the
command for you to run.

<details>
<summary>How Git signs in to the host</summary>

`ci login` runs `cf access login` (or `cloudflared access login`) and
makes `effect-ci` Git's credential helper for the host:

```ini
[credential "https://<host>"]
	helper =
	helper = !f() { test "$1" = store || '/path/to/node' '/path/to/effect-ci' git-credential "$1"; }; f
[http "https://<host>"]
	proactiveAuth = basic
```

```console
$ printf 'protocol=https\nhost=<host>\n\n' | ci git-credential get
username=effect-ci
password=eyJhbGciOiJSUzI1NiIs…        # your Access JWT for the host (cf access token)
password_expiry_utc=1796893591
```

| Signed in with | Password |
| --- | --- |
| `ci login` (browser) | The Access session's JWT. An expired one signs in again from a terminal, never in CI. |
| `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` | The JWT Access issues for the service token. Use this for agents. |
| `CF_ACCESS_TOKEN` | That JWT. |
| `EFFECT_CI_REMOTE_TOKEN` | The host API token. |

The host checks the JWT's signature, issuer and audience
([git-auth.ts](../../apps/effect-ci/src/git-auth.ts)).
The host skips a check only on a pass it recorded itself. Without a host, a GitHub
Actions job with `id-token: write` and `EFFECT_CI_CHECK_PRIVATE_KEY` can sign a pass
for later runs. A laptop's or agent's pass counts for neither.

</details>

## Deploy with short-lived credentials

Deploy the [credential service](../../apps/github-actions-runner/OIDC.md) for your
repository and Worker, then wrap your deploy command in GitHub Actions:

```sh
EFFECT_CI_REMOTE_URL=https://<credential-service> ci oidc --worker my-app -- pnpm exec cf deploy
```

The job needs `id-token: write`. The child command
gets Cloudflare credentials that are revoked when it exits. `--scopes` asks for
fewer permissions; the default is `workers:edit`. The service's operator decides
the account and the most a project can get.

## Make CI faster from its profile

`ci profile` says where the last run's time went. Give it to your agent as JSON:

```console
$ ci profile --format=json
```

> Our CI is slow. Below is the output of `ci profile` for its last run. Make the next run faster. Every check that runs today must still run.

We tried that once on our own CI, and the run went from 63.6 s to 31.1 s. The
agent split one long command into seven steps that run at the same time.

<details>
<summary>How we ran it</summary>

- One run before and one after, on 2026-12-23: effect-ci 0.1.309 on an Apple
  M2 Pro with 10 cores, macOS 26.6.2, dependencies already installed.
- The project was this repository at the commit before we sped its CI up
  ourselves. We added the file `ci.replay.ts`, because today's `ci` can't read
  the workflow file from that time.
- The agent was Claude Opus 5.5. It had only the project and the profile: no
  network, no memory and no notes. It had one try, which took 4 min 40 s.
- The second run used another clean copy of the project with the agent's
  change, on the same machine.
- A bar on the homepage is one command's own time. The rest of each total is
  loading, installing and saving what the checks read. Each command takes
  longer in the second run, because all seven share the machine.
- To see that no check was lost, we planted a mistake for each of the seven.
  Each one failed.

</details>

## Reference

| Command | Does |
| --- | --- |
| `ci list` | List the actions you can run. |
| `ci run [actions…]` | Run the workflow, or the named actions, here. `--step <id>` runs one step by its id, exported or not; with `--needs <id>` it fails when that step does. `--force` skips caches. `--log=grouped` prints one step at a time instead of prefixing each line with its step. `-v` logs step details; `-vv` adds debug. |
| `ci plan [actions…]` | Print the graph without running it, for each event when no target is named. `--format=text\|json\|mermaid\|dot`. |
| `ci --workflow <file or dir> run\|plan\|list` | Use this workflow instead of discovering `.agents/ci.ts`. |
| `ci login [url]` | Sign in to your host and make `ci git-credential` Git's helper for it. Given a URL in a project without a host, it adds that host as the `cloudflare` remote. |
| `ci push [--to <remote>]` | Push `HEAD` to your host and follow its run. |
| `ci merge [-m <message>] [--into <branch>] [--to <remote>]` | Squash this branch onto the default branch, pushing the branch with it. Main moves only if its checks pass. |
| `ci ssh <check> [-- <command>] [--yes] [--to <remote>]` | Run a check of your last push again, and open its machine when it fails: a shell, or one command with its output and exit code ([look inside](#look-inside-a-failed-check)). |
| `ci approve <commit>.<question> [--branch <branch>] [--to <remote>]` | Pass on a person's yes to a question the commit's run waits on, and follow the run to its end ([approvals](#approvals)). Without the question it lists those that wait. `ci reject` passes on a no. |
| `ci profile [<run or commit>]` | Show where CI's time went: every call, the commands inside a script with their times, and the time no call covers. Without a run, the last `ci run` or push from this checkout, whichever was later. It runs nothing. A run is its id or the URL `ci push` prints; the last 20 local runs are kept in `.effect-ci`, their names and times only. |
| `ci profile [<run or commit>] <step>` | The same for one step, by the name `ci run` gives it: the last run or `ci push` here that had it, with its calls and, for a local run, those of the steps it needed. It never runs anything. A reused step shows the run that did the work. A step comes before a commit of the same name. |
| `ci profile [<run or commit>] [<step>] --format=otlp` | The same run as an OpenTelemetry trace (OTLP JSON), for any viewer that opens one, such as Jaeger: `ci profile --format=otlp > trace.json`. The run, its steps, their calls and the commands inside a script, with OpenTelemetry's own names for CI (`cicd.pipeline.*`), and `effect_ci.reused` and `effect_ci.why`. It is only printed, never sent anywhere. A reused step has only the time it took to find out. |
| `ci profile <run> <after run>` | Compare two runs' phases before → after. |
| `ci profile <run>... --budgets` | Fail when the runs' median time in a phase is over its budget in `.agents/budgets.json`, or when a plan that should need no Container used one. Give three runs, so one cold Container fails nothing. `ci push` prints the same lines after a push without failing it. |
| `ci doctor` | Check host access without starting a run. |
| `ci oidc [--worker <name>] [--scopes <list>] -- <command>` | Run a command with short-lived Cloudflare credentials. |
| `ci setup [--name <host>] [--plan]` | Deploy or update your project's host on Cloudflare, `effect-ci-<project>` unless you name one, and the API tokens that give runs on main deploy credentials, after `cf auth login`. In a terminal it then runs `ci login` for the host unless its Access session is still valid, has the host build the image of the project you run it in, and prints where the GitHub Actions variable and secrets come from. `--plan` previews it. |
| `ci setup --budget <dollars>` | Change what the host's Containers may cost a month, or `off`, and nothing else ([budget](../../apps/effect-ci/SELF-HOST.md#budget)). |
| `ci secrets` | List the secrets on your host and where each may go, never a value ([secrets](../../apps/effect-ci/SELF-HOST.md#secrets)). |
| `ci secrets set <NAME> --host <host>` | Set or replace a secret. It asks for the value without showing it, or reads it from stdin: `< token.txt`. `--host` is where it may go, such as `api.example.com`; repeat it for more. |
| `ci secrets remove <NAME>` | Delete a secret. |
| `ci connect github [--org <org>]` | Connect GitHub repositories to your host: each push to them runs there, and its result shows on the commit as "Effect CI", linked to the run. The first time, your browser makes the host's own private GitHub App in one click (`--org` makes it in an organization you own); then you pick repositories. After that it opens the picker ([GitHub](../../examples/GITHUB.md)). |
| `ci feedback` | How to report a paper cut in effect-ci: when, what to leave out, and the command. Written for agents; every failed command points to it. |
| `ci feedback send --title <title> --actual <what happened> [--command <command>] [--impact blocked\|worked_around\|friction] [--type bug\|friction\|feature\|docs] [--task …] [--expected …] [--workaround …] [--suggestion …] [--message …] [--repo <owner/name>] [--dry-run\|--yes\|--web]` | Open a GitHub issue about it. Without `--yes` it only prints the issue, for the person to approve. With `--yes` and a signed-in `gh` it opens the issue under their account; without `gh`, or with `--web`, it opens GitHub's new-issue page filled in. It adds the effect-ci, Node.js and OS versions and the agent's name, nothing else. |
| `ci teardown [--name <host>] [--yes]` | List what `ci setup` created on Cloudflare; `--yes` deletes it. A host with other projects on it needs `--name`. Artifacts repositories, which hold your pushed code, are kept and their delete commands printed ([teardown](../../apps/effect-ci/SELF-HOST.md)). |
| `ci --env-file <path> push\|merge\|approve\|reject\|profile\|ssh\|doctor\|oidc` | Load host settings from a file. |
| `ci --version [-v]` | Print the version; `-v` shows which install runs. |
| `ci --no-local …` | Keep the global `ci` instead of the project's installed one. |

Every command takes `--format=text|json`. Output is JSON when a coding agent
runs the CLI (detected with `@vercel/detect-agent`, including `AI_AGENT`) and
text otherwise.

`ci` finds `.agents/ci.ts` (or `.mts`, `.js`, `.mjs`) in the current
directory or the nearest parent. Its default export is the workflow; its other
exported actions and workflows run by name, such as `ci run nightly`.

| Variable | Meaning |
| --- | --- |
| `EFFECT_CI_REMOTE_URL` | Host URL. Wins over the project's Git remote and profiles. `--env-file` also reads the host's `EFFECT_CI_PUBLIC_URL`. |
| `EFFECT_CI_CONFIG` | Where `ci login` saves the host. Default `~/.config/effect-ci/config.json`. |
| `EFFECT_CI_REMOTE_PROFILE` | Private remote profiles. Default `~/.config/effect-ci/remotes.json`. |
| `EFFECT_CI_NO_LOCAL` | `1` does what `--no-local` does. |
| `EFFECT_CI_REVISION` | Commit a local run reports. Default `GITHUB_SHA`. |
| `EFFECT_CI_BASE_REVISION` | Commit `source.changes()` compares against, for example `HEAD~1`. |
| `EFFECT_CI_ENV` | Comma-separated names the local run allows for [CI.env](../ci/SECRET.md#cienv). |
| `EFFECT_CI_APPROVAL`, `EFFECT_CI_APPROVAL_<TITLE>`, `EFFECT_CI_APPROVAL_<STEP>` | Answer approvals without a prompt: `approved` (or `true`) or `rejected` (or `false`). The approval's own (`EFFECT_CI_APPROVAL_SHIP_IT` for "Ship it?") wins, then its step's, then `EFFECT_CI_APPROVAL` for all. |
