# Compare Turborepo build times with one or many containers

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare`, `@effect-ci/local-container`, `@effect-ci/alchemy-cloudflare`, `@effect-ci/app` are not on npm.

Should Effect CI split a Turbo task graph across Containers by default, only for
tasks a project tags `ci`,
or not at all?

This example measures it. It generates a Turbo monorepo shaped like a product repo,
then runs the same commit three ways, every run starting with an empty cache:

| | where | how |
|---|---|---|
| **a** | GitHub `ubuntu-latest` (4 vCPU) | one `turbo run build test typecheck` |
| **b** | one Cloudflare Container (`standard-4`, 4 vCPU) | the same `turbo run`, as one CI action |
| **c** | one Cloudflare Container **per Turbo task** (`standard-4` each) | one CI action per task, linked like Turbo's graph |

All three run identical files: the same generator output, lockfile-free `npm install`,
Turbo 2.11.10, TypeScript 7.1.1-rc, Vitest 5.1.2 and esbuild 0.28.1.

## Short answer

Splitting loses on small graphs and wins big on large ones. It never wins by
default:

| size (packages × modules) | Turbo tasks | GitHub, one `turbo run` | one Container | split, best variant | split vs. one Container |
|---|---|---|---|---|---|
| 10 × 12 | 30 | 14.6s | 12.7s | 33.3s | **2.6× slower** |
| 20 × 12 | 60 | 29.3s | 26.4s | 33.8s | 1.3× slower |
| 30 × 12 | 90 | – | 40.4s | 30.8s | 1.3× faster |
| 40 × 12 | 120 | 59.7s | 54.4s | 42.2s | 1.3× faster |
| 40 × 48 | 120 | 238.5s | 209.3s | 54.0s | **3.9× faster** |
| 80 × 24 | 240 | 272.8s | 210.3s | 44.8s | **4.7× faster** |

These are median task-graph times: from an installed workspace to the last task
finished, 5 runs each (10 at 30 × 12). The best split variant costs 3.4–8.2× more
Container time than one Container doing the same work. The shipped
`turbo.tags("ci")` adapter cannot run any of these sizes; see
[the shipped adapter](#the-shipped-turbotagsci).

## The workload

[`scripts/generate.mjs`](./scripts/generate.mjs "source") writes a deterministic
(seeded) npm-workspaces monorepo. It has five layers: foundation → data → domain →
feature libraries → apps. Each library depends on one package from the layer below
plus up to two from any lower layer. Each app depends on 3–6 domain/feature
libraries. 15% of packages are apps.

```sh
node scripts/generate.mjs --out app --packages 40 --modules 12
# Generated 40 packages (34 libraries in layers 5/9/10/10, 6 apps), 80 dependency edges, 480 modules, 480 test files → app
```

`--packages` sets the graph's width and `--modules` the code per package. Each module is
about 200 lines of typed TypeScript: a discriminated-union event model, a parser,
an indexed store and reports that import the module's dependency packages. Each
module has a Vitest suite that round-trips 2,000 generated records. Every package
has three tasks:

| task | libraries | apps |
|---|---|---|
| `build` | `tsc` emit with declarations | esbuild bundle |
| `typecheck` | `tsc --noEmit` | `tsc --noEmit` |
| `test` | `vitest run` | `vitest run` |

All three depend on `^build`, so the slowest chain is always five tasks deep. There
are no sleeps and no synthetic CPU loops. The [Turbo configuration](./scripts/generate.mjs#L287-L296 "source")
tags every task `ci`.

## How each mode runs

[`.agents/ci.ts`](./.agents/ci.ts "source") defines every
mode from one `benchWorkflow({ mode, packages, modules })`. Each mode checks out,
generates and installs in the same way:

- **`single`**: one action runs `turbo run build test typecheck`. Turbo schedules all
  tasks on 4 vCPUs.
- **`split-remote-cache-check`** (the best split): one action reads Turbo's dry-run
  graph. Then each task becomes its own step that returns no workspace, dependency-linked like the graph.
  Each check forks a Container from the installed workspace and runs
  `turbo run <pkg>#<task>`. Prerequisite outputs arrive through a **Turbo remote
  cache**: a 30-line v8 artifacts API on the bench Worker
  ([`src/worker.ts`](./src/worker.ts#symbol=TurboCache "source")). Each run uses a
  new cache namespace. A check returns no workspace, so nothing is snapshotted after a task.
- **`split-remote-cache`**: the same split with `CI.step` tasks. The runner
  snapshots each forked task's workspace, as it must for a step's result.
- **`split`**: the shipped `CI.Toolchain.turbo(workspace).tags("ci")`.

Runs `b` and `c` use the bench Worker's Workflow, with the Cloudflare runner
`workflowEntrypoint`. Its settings are `cache: false`, the managed
`cloudflare/debian-trixie` image and `standard-4` instances. The standalone
Effect CI host can't run `c`: it runs a project's whole workflow with
`effect-ci run` inside one Container, so a split graph would share that
Container. The Worker runs under two runner settings:

| setting | Worker | used for |
|---|---|---|
| `workspaceSnapshots: "when-needed"` (the runner default) | `turbo-split-bench-live`, `turbo-split-bench-check` | the headline numbers |
| `reuseWorkspace: false` (like [turbo-distributed](../turbo-distributed)) | `turbo-split-bench` | a snapshot after every action |

## Results

Medians of 5 runs (10 at 30 × 12). Times in seconds. *Task graph* starts when the
workspace is installed (and, for splits, the graph read) and ends with the last
task. *Slowest chain* is the chain of prerequisites behind the last task to finish:
the time Turbo reported for those tasks, the wall time of their command steps
(Container restore + Turbo start + cache transfer + the task), and their
snapshot commits. *Container time* sums the time every task Container was busy.

| size | how | runs | whole run | task graph | slowest chain: Turbo work / exec / snapshots | summed task work | Containers | Container time |
|---|---|---|---|---|---|---|---|---|
| 10x12 | GitHub ubuntu-latest, one `turbo run` | 5 | 27.0s | 14.6s | 13.0s / – / – | 109.7s | – | – |
| 10x12 | Cloudflare, one Container, one `turbo run` | 5 | 31.2s | 12.7s | 11.0s / – / – | 93.7s | 1 | 12.7s |
| 10x12 | Cloudflare split, remote cache, no task snapshots | 5 | 50.9s | 33.3s | 5.7s / 24.7s / 0.0s | 37.4s | 30 | 95.4s |
| 10x12 | Cloudflare split, remote cache, snapshot after each task | 5 | 75.4s | 58.1s | 4.8s / 21.2s / 27.3s | 37.5s | 30 | 251.2s |
| 10x12 | Cloudflare, one `turbo run`, `reuseWorkspace: false` | 5 | 57.5s | 13.8s | 11.4s / – / – | 99.7s | 1 | 13.8s |
| 10x12 | Cloudflare split, remote cache, `reuseWorkspace: false` | 5 | 88.0s | 45.4s | 5.3s / 16.2s / 28.7s | 37.0s | 30 | 243.4s |
| 10x12 | Cloudflare shipped `turbo.tags("ci")` | 1 | failed: the plan exceeds 48 KiB | | | | | |
| 20x12 | GitHub ubuntu-latest, one `turbo run` | 5 | 48.0s | 29.3s | 17.4s / – / – | 260.2s | – | – |
| 20x12 | Cloudflare, one Container, one `turbo run` | 5 | 45.6s | 26.4s | 14.3s / – / – | 232.2s | 1 | 26.4s |
| 20x12 | Cloudflare split, remote cache, no task snapshots | 5 | 54.4s | 33.8s | 6.2s / 20.7s / 0.0s | 76.3s | 60 | 199.6s |
| 20x12 | Cloudflare split, remote cache, snapshot after each task | 5 | 88.1s | 60.1s | 6.1s / 20.2s / 27.1s | 76.1s | 60 | 519.0s |
| 20x12 | Cloudflare, one `turbo run`, `reuseWorkspace: false` | 5 | 70.1s | 27.1s | 14.6s / – / – | 236.4s | 1 | 27.1s |
| 20x12 | Cloudflare split, remote cache, `reuseWorkspace: false` | 5 | 91.0s | 48.4s | 5.6s / 17.3s / 31.3s | 78.2s | 60 | 533.7s |
| 30x12 | Cloudflare, one Container, one `turbo run` | 10 | 58.7s | 40.4s | 17.6s / – / – | 372.2s | 1 | 40.4s |
| 30x12 | Cloudflare split, remote cache, no task snapshots | 10 | 48.4s | 30.8s | 5.8s / 20.6s / 0.0s | 115.2s | 90 | 308.2s |
| 40x12 | GitHub ubuntu-latest, one `turbo run` | 5 | 84.0s | 59.7s | 20.0s / – / – | 563.9s | – | – |
| 40x12 | Cloudflare, one Container, one `turbo run` | 5 | 71.7s | 54.4s | 17.5s / – / – | 510.2s | 1 | 54.4s |
| 40x12 | Cloudflare split, remote cache, no task snapshots | 5 | 61.8s | 42.2s | 7.7s / 25.6s / 0.0s | 161.0s | 120 | 447.1s |
| 40x12 | Cloudflare split, remote cache, snapshot after each task | 5 | 93.3s | 71.8s | 7.1s / 32.7s / 28.1s | 155.6s | 120 | 1127.2s |
| 40x12 | Cloudflare, one `turbo run`, `reuseWorkspace: false` | 5 | 102.1s | 51.1s | – / – / – | – | 1 | 51.1s |
| 40x12 | Cloudflare split, remote cache, `reuseWorkspace: false` | 5 | 108.7s | 51.3s | 6.4s / 21.5s / 28.9s | 161.8s | 120 | 1030.5s |
| 40x48 | GitHub ubuntu-latest, one `turbo run` | 5 | 257.0s | 238.5s | 81.9s / – / – | 2206.1s | – | – |
| 40x48 | Cloudflare, one Container, one `turbo run` | 5 | 232.7s | 209.3s | 71.0s / – / – | 1934.2s | 1 | 209.3s |
| 40x48 | Cloudflare split, remote cache, no task snapshots | 5 | 74.1s | 54.0s | 18.9s / 42.4s / 0.0s | 378.0s | 120 | 701.8s |
| 40x48 | Cloudflare split, remote cache, snapshot after each task | 5 | 95.4s | 77.6s | 14.5s / 40.5s / 27.2s | 354.5s | 120 | 1315.9s |
| 40x48 | Cloudflare, one `turbo run`, `reuseWorkspace: false` | 5 | 259.8s | 213.7s | – / – / – | – | 1 | 213.7s |
| 40x48 | Cloudflare split, remote cache, `reuseWorkspace: false` | 5 | 128.0s | 62.2s | 15.0s / 30.6s / 30.6s | 366.1s | 120 | 1263.1s |
| 80x24 | GitHub ubuntu-latest, one `turbo run` | 5 | 290.0s | 272.8s | 56.0s / – / – | 2634.9s | – | – |
| 80x24 | Cloudflare, one Container, one `turbo run` | 5 | 229.2s | 210.3s | 41.4s / – / – | 2038.7s | 1 | 210.3s |
| 80x24 | Cloudflare split, remote cache, no task snapshots | 5 | 66.2s | 44.8s | 11.3s / 33.8s / 0.0s | 447.3s | 240 | 1211.6s |
| 80x24 | Cloudflare split, remote cache, snapshot after each task | 5 | 103.6s | 83.7s | 9.8s / 42.4s / 27.5s | 474.9s | 240 | 2479.6s |
| 80x24 | Cloudflare, one `turbo run`, `reuseWorkspace: false` | 5 | 256.8s | 202.1s | – / – / – | – | 1 | 202.1s |
| 80x24 | Cloudflare split, remote cache, `reuseWorkspace: false` | 5 | 103.1s | 57.5s | 12.2s / 26.9s / 30.6s | 473.9s | 240 | 2296.0s |

GitHub's *whole run* is the job, from runner start to finish. Cloudflare's runs from
Workflow start to end, including checkout and install. For a single run, Turbo work on the slowest
chain is Turbo's own critical path from `--summarize`. The `reuseWorkspace: false`
Worker was deployed before single runs reported that, so its single rows leave it out
from 40 × 12 up. The split's *summed task work* counts each
task's own `turbo run`, including restoring its prerequisites from the remote cache.

### The shipped `turbo.tags("ci")`

It does not run at any size here:

- **Hosted, 10 × 12**: the plan action fails with `Turbo prototype result exceeds 48 KiB`
  before any task runs. The 30-task dry-run plan is larger than the adapter's
  inline-manifest limit.
- **Locally, 6 × 1** (6 packages, 1 module each; the smallest graph with four
  library layers): it fails at the fourth layer's build with `Turbo result exceeds
  the prototype byte limit`. Each task carries every transitive prerequisite's
  outputs and cache archives inline, and one generated library's `dist` alone is
  about 150 KB.
- **Scriptless tasks are rejected.** Libraries originally had no `typecheck` script,
  and Turbo planned `<NONEXISTENT>` nodes for them, which the adapter refuses
  (`Unsupported distributed Turbo task`). Every package now has the script. Real
  repositories often don't.

## Where the split's time goes

With no task snapshots, the slowest chain is always 5 tasks. Its cost has three parts:

| size | one-time fork snapshot of the installed workspace | overhead per hop (exec − Turbo work) | Turbo work on the chain |
|---|---|---|---|
| 10 × 12 | 9.9s | 3.8s | 5.7s |
| 20 × 12 | 12.3s | 3.0s | 6.2s |
| 30 × 12 | 9.6s | 3.1s | 5.8s |
| 40 × 12 | 10.6s | 3.6s | 7.7s |
| 40 × 48 | 11.0s | 4.8s | 18.9s |
| 80 × 24 | 10.4s | 4.5s | 11.3s |

So a split graph costs about **10s + 5 × 4s ≈ 30s before any real work**, whatever
the repo's size. One Container instead grows with total work divided by 4 vCPUs. Both reach about 30s near 20–30 packages of this shape. Past that, the
split's time follows the slowest chain (11–19s of Turbo work), while one Container's
follows the sum (1,900–2,000s of task time at the largest sizes).

Snapshotting each task's workspace adds about 5.5s per hop: +27s on the chain and
2–2.6× the Container time. That variant beats one Container only from 40 × 48 up. Dependents never read those snapshots. Outputs travel through the remote cache.

## What it shows

1. **Splitting by default would make most repositories slower.** At 10 packages the
   split takes 2.6× as long as one Container (33.3s vs. 12.7s), and at 20 packages 1.3× as long.
   About 30s of per-graph overhead is fixed: forking, restoring a Container per task, starting
   Turbo and moving outputs. It can't pay off until one machine needs more than
   about 30–40s for the graph.
2. **Large graphs win big, when the slowest chain is short.** At 40 × 48 and 80 × 24 one
   Container needs 209–210s, while the split needs 45–54s (3.9–4.7×). The split's time
   tracks the slowest chain, not the total. A deep chain (here always 5 tasks) adds about 4s
   per hop on top of its own work.
3. **It always costs more compute.** The best split used 3.4× (40 × 48) to 8.2× (40 × 12)
   the Container time of one Container. Each task restores a 150 MB installed workspace, and that
   adds up across 30–240 Containers. Faster results are paid for in Container time, not
   gained for free.
4. **The transport decides whether it works at all.** The shipped adapter's inline
   manifest (48 KiB, carried through Workflow step values) can't hold one realistic
   package's outputs. A Turbo remote cache, Turbo's own mechanism, carried every size
   here with no failed runs.
5. **Snapshotting each task wipes out most of the win.** A task whose outputs travel through
   the cache doesn't need its workspace saved. Returning its workspace, it pays about 5.5s per hop.
   Returning nothing, it pays nothing.
6. **One Cloudflare Container matches GitHub.** `standard-4` ran the same `turbo run`
   in 0.77–0.91× the time of `ubuntu-latest`. The single-machine baseline is fair.
7. **Container CPU varies.** At 30 × 12, three of ten single runs took 68–71s instead of
   35–42s. Those runs did about twice the summed task work for the same 90 tasks. That is
   why that size has 10 runs. Medians hide this; every run is in `results/`.

## Recommendation

**Don't split by default. Split only tasks the project tags `ci`, as an opt-in.**
Then make splitting worth opting into:

- Move prerequisite outputs through a Turbo remote cache instead of inline manifests.
- Run each task as a check, so no workspace snapshot is taken after it.
- Drop the 256-task, 48 KiB and scriptless-task limits.

A later "auto" mode could suggest the tag from evidence instead of guessing: a
previous single-machine graph over about 45s whose critical path is under a third
of it. The default should stay one machine, where Turbo's own scheduler already
wins for small and medium repositories with about an eighth of the Container time.

## Run it

Locally (file snapshots on one machine: graph and transport only, no timing claim):

```sh
cd examples/turbo-split-bench
BENCH_MODE=single BENCH_PACKAGES=40 BENCH_MODULES=12 effect-ci run --format=text
```

Hosted, on your own Cloudflare account (`cf auth login` first; it creates three
Workers with Workflows and Containers):

```sh
pnpm exec alchemy deploy --stage turbo-split-bench                       # reuseWorkspace: false
BENCH_SNAPSHOTS=when-needed pnpm exec alchemy deploy --stage turbo-split-bench-live
BENCH_SNAPSHOTS=when-needed BENCH_WORKER=turbo-split-bench-check pnpm exec alchemy deploy --stage turbo-split-bench-check
git push origin HEAD   # Containers clone the revision from GitHub
node bench.ts cloudflare --snapshots when-needed --mode single --size 40x48 --runs 5 --revision $(git rev-parse HEAD)
node bench.ts cloudflare --snapshots when-needed --worker turbo-split-bench-check --mode split-remote-cache-check --size 40x48 --runs 5 --revision $(git rev-parse HEAD)
git push origin HEAD:bench/turbo-split   # GitHub baseline: .github/workflows/turbo-split-bench.yml
node bench.ts github --run <run id>
node bench.ts report
```

[`bench.ts`](./bench.ts "source") starts Workflow instances through the Cloudflare API
and reads each instance's step timings. It writes one row per run to `results/` and
the raw instance to `results/raw/` (about 15 MB, not committed). Step outputs are truncated at about 1 KB, so
single runs print only [`scripts/analyze.mjs`](./scripts/analyze.mjs "source")'s
JSON. The driver rebuilds each split run's task graph by regenerating the same
seeded monorepo.

## Limits

- **One graph shape.** Five layers, so the chain is always 5 tasks. A deeper graph
  pays more per-hop overhead. A flatter one pays less. TypeScript 7 (native) keeps
  each task short. Slower per-task tools (JavaScript `tsc`, larger test suites) raise
  task work against the fixed overhead and move the crossover toward smaller repositories.
- **The remote cache is a bench prototype.** Anyone holding a run's unguessable
  namespace can read or write that namespace, and nothing else authenticates it. It is
  not part of Effect CI's adapter. It measures the best case for a cache-based transport.
- **Install is not split.** Every split task forks the installed workspace.
  Install time is in *whole run* for every mode and is the same across them.
- **No warm caches.** Every run starts empty, which is the worst case for splitting
  and for one machine alike. A warm Turbo cache would shrink both.
- **Measured 2026-12-10** on one personal Cloudflare account and GitHub's public
  runners, revisions `b0419709` (`reuseWorkspace: false`), `c236423a` and `bb12afe6`
  (`when-needed`) of this branch. The sibling work on concurrent independent actions
  doesn't change these runs: every split already dispatches ready tasks in parallel.
