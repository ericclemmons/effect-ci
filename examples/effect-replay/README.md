# Replay a real repository's week of CI

> [!NOTE]
> Runs inside this repository only: `@effect-ci/cloudflare`, `@effect-ci/alchemy-cloudflare`, `@effect-ci/app` are not on npm.

What would a week of [Effect-TS/effect](https://github.com/Effect-TS/effect)'s CI
have looked like on Effect CI? This case study replays real commits, the ones its
contributors and agents actually pushed, and compares them with the GitHub Actions
runs those same commits already had.

There is no fork and no zero-config: Effect's `Check` workflow is translated into an
`.agents/ci.ts` workflow, and each replayed commit is the upstream commit plus a
`.cloudflare/ci/` Dockerfile and run script, pushed to Cloudflare Artifacts.

## The GitHub baseline

[`scripts/collect-github.ts`](./scripts/collect-github.ts "source") records every
`Check` run (`.github/workflows/check.yml`) from 2026-12-03 to 2026-12-10, with each
job's runner, queue time and steps.
[`scripts/analyze-github.ts`](./scripts/analyze-github.ts "source") summarizes them into
[`data/github-summary.json`](./data/github-summary.json). The raw runs are committed gzipped as `data/github-check-runs.jsonl.gz` (`gunzip -k` it first).

```sh
node scripts/collect-github.ts Effect-TS/effect check.yml 2026-12-03 data/github-check-runs.jsonl
git clone --bare --filter=blob:none https://github.com/Effect-TS/effect.git /tmp/effect.git
node scripts/analyze-github.ts data/github-check-runs.jsonl /tmp/effect.git > data/github-summary.json
```

| | |
|---|---|
| `Check` runs | 1,684 (1,434 pull request, 247 push to `main`, 3 manual) |
| jobs | 37,441: 23 per green PR run |
| PR branches / authors | 286 / 56; median 4 pushes per branch (p90 8) |
| agent PRs | 672 of 1,434 PR runs come from `agent/*` branches; 133 of 197 merged PRs are `effect-bot` |
| runner time | 108,000 minutes (1,800 hours): 63k on 4x8 larger runners, 24k on 2x8 larger runners, 21k `ubuntu-latest` |
| per green PR run | 64 runner minutes |

Wall time of green runs, from the first job queued to the last job finished:

| | runs | p50 | p90 | max |
|---|---|---|---|---|
| pull request | 637 | 7.4 min | 38.7 min | 79.1 min |
| push to `main` | 81 | 6.3 min | 11.5 min | 26.4 min |

### Where the time goes

| | |
|---|---|
| **cancelled runs** | 692 of 1,434 PR runs and 164 of 247 `main` runs were cancelled by `cancel-in-progress` when a newer push arrived. They had used **55,000 runner minutes, 51% of the week**. Only 81 commits on `main` ever got a green `Check`. |
| **setup** | 27% of step time (21,000 minutes) is checkout, `pnpm install`, container image pulls and Chromium install, repeated in all 23 jobs of every run. |
| **queueing** | the slowest job in a green PR run waited 0.4 min for a runner at p50, **33 min at p90**. That queue, not the checks, is the PR p90. |
| **re-checking a passed tree** | 34 runs (1,955 minutes) checked a git tree that had already passed `Check` earlier in the week. |

Each check job is short: the median green job takes 0.8–6 minutes
(see `greenJobMinutes` in the summary). The longest are `Bundle` (6.0 min), `Test (Node)` (5.1 min) and `Test (Bun)`/`Test (Deno)` (4.5 min).

## Where a CI could do better

[`scripts/analyze-opportunities.ts`](./scripts/analyze-opportunities.ts "source") reads the
same runs plus a blob-less clone (trees only), and writes
[`data/opportunities.json`](./data/opportunities.json). These are measurements of
GitHub's week. What Effect CI would save is a hypothesis until the replay measures it.

```sh
node scripts/analyze-opportunities.ts data/github-check-runs.jsonl /tmp/effect.git > data/opportunities.json
```

### Pushes outrun the CI, so cancelling is right, but per run it throws away finished work

| | agents (`agent/*`) | humans |
|---|---|---|
| time to the next push on the branch, p10 / p50 | 2.4 / 6.3 min | 2.1 / 8.6 min |
| next push lands before a 7-minute run could finish | 295 of 548 (54%) | 276 of 600 (46%) |

`cancel-in-progress` cancels the whole run:

| cancelled PR runs (692) | |
|---|---|
| jobs that had already **finished green**, thrown away | 15,391 min |
| jobs killed mid-flight | 8,846 jobs, 36,249 min |
| killed at ≥75% of that job's typical duration | 4,578 of the 8,846 |

The next push usually changes little:

| consecutive pushes on a PR branch (902 pairs) | |
|---|---|
| files changed, p50 / p90 | 2 / 9 |
| touch exactly one package or root area | 599 (66%) |
| touch two | 201 |
| touch three or more | 102 |

### `main` is mostly unverified

`main` runs share one concurrency group, so each merge cancels the run before it.
Of 199 commits pushed to `main`, **138 had their run cancelled and only 59 got a green
`Check`**: about 3.4 commits landed for each verified point on `main`.

### A PR's green checks rarely carry over to `main` unchanged

Compare each merged PR's last green commit with its merge commit on `main`
(180 PRs with a known diff):

| | |
|---|---|
| merge commit has the **same tree** as the PR's last green commit | 22 |
| files that differ, p50 / p90 | 43 / 239 |
| difference touches `packages/effect`, which nearly every test reads | 155 |
| GitHub runner minutes spent on `main` runs of merge commits | 5,527 |

`main` moves about 25 merges a day, so a PR's result usually doesn't describe
what lands. Reuse keyed by tree only covers the 22 identical trees. A merge queue
that checks the rebased commit **before** it lands makes the run on `main` unnecessary,
and every landed commit verified.

### Jobs run when their inputs didn't change

The `dprint plugin` job builds and tests `packages/tools/dprint`. Of 1,009 runs with a
known diff, **34 changed `packages/tools/dprint`, `pnpm-lock.yaml` or `.github`**. The
other 975 spent 1,652 minutes re-checking unchanged inputs.

### Smaller signals

- A failing run's first failed job finished at 2.4 min (p50), and the run finished at 6.8 min.
  GitHub shows each failed job as it lands, so this saves runner time, not the developer's wait.
- 18 runs were manual reruns (attempt 2).
- At peak, 262 jobs ran at once.

## The pilot

[`scripts/pick-pilot.ts`](./scripts/pick-pilot.ts "source") picks 20 merged PRs in
proportion to who opened them, spread across push counts, and keeps PRs that failed
before passing. [`data/pilot.json`](./data/pilot.json) lists every push of each one,
plus its merge commit on `main`:

| | |
|---|---|
| PRs | 20: 12 by agents (`effect-bot`), 8 by different human authors |
| commits to replay | 177 PR pushes + 20 merge commits |
| PRs with a failed run before green | 9 |

```sh
gh pr list -R Effect-TS/effect --state merged --limit 400 --search "merged:>=2026-12-03" \
  --json number,author,mergedAt,headRefName,mergeCommit,title,additions,deletions > data/merged-prs.json
node scripts/pick-pilot.ts data/merged-prs.json data/github-check-runs.jsonl 20 > data/pilot.json
```

## Replaying a commit on Effect CI

[`scripts/replay.ts`](./scripts/replay.ts "source") replays upstream commits on a bench
Worker on the personal account, `https://effect-replay-bench.ericclemmons.workers.dev`
([`alchemy.run.ts`](./alchemy.run.ts "source"), [`src/worker.ts`](./src/worker.ts "source")).
For each SHA, it:

1. fetches the commit from GitHub (depth 1) and adds `.cloudflare/ci/` as a child commit,
   [`Dockerfile`](./.cloudflare/ci/Dockerfile "source") and [`run.sh`](./.cloudflare/ci/run.sh "source")
2. pushes the child to the Artifacts repo `effect-replay/effect`, as `replay/<sha>`
3. builds the toolchain image in a run when no run has built this Dockerfile and lockfile yet
4. starts the Workflow, waits for it and writes `data/replay/<sha>.json`

The image is named the way `CI.image` names a Dockerfile, by a hash of its content,
extended with every file the Dockerfile `COPY`s from the commit: `pnpm-lock.yaml`,
`pnpm-workspace.yaml` and `patches/`. A new lockfile means a new image. The image build
pushes to the account registry, and the driver then prepares the image.

```sh
cd examples/effect-replay
pnpm exec alchemy deploy --stage effect-replay-bench    # ALCHEMY_STATE_PASSPHRASE from .cache/alchemy-passphrase
node scripts/replay.ts <upstream-sha>...                # every job; one Workflow run per SHA, one after another
node scripts/replay.ts <sha> --jobs "Static,Test (Node)" # a subset → data/replay/partial/
node scripts/replay.ts wait <sha> <instance-id>         # resume waiting for a started run
node scripts/replay.ts compare data/replay/<sha>.json   # job-by-job table against GitHub's run of that SHA
node scripts/replay.ts lockfiles                        # distinct lockfiles among the pilot's commits
node scripts/replay.ts pilot --speed 10 --dry-run       # the pilot's schedule (not run yet)
```

It refuses any account but `*.ericclemmons.workers.dev`.

[`.agents/ci.ts`](./.agents/ci.ts "source") is `check.yml`:
each GitHub job or matrix entry is a step with its own `standard-4` Container
(4 vCPU, 12 GiB), started from the lockfile's image. There is no shared install and no
snapshot. Each job:

1. does a shallow checkout of the commit from Artifacts
2. runs `pnpm install --offline --frozen-lockfile` against the image's store, which only links
3. runs the job's `run:` steps verbatim, with the job's env and Node version

[`src/worker.ts`](./src/worker.ts "source") runs the jobs side by side in one Workflow
instance, each with its own runner. Each runner's step names are prefixed `<job>/`.
Its default export, every job as a check of one workflow, is what `effect-ci plan` shows; the
Worker doesn't run it.

### The lockfile's image

[`Dockerfile`](./.cloudflare/ci/Dockerfile "source") bakes in two things on top of the toolchain:
- **Effect's dependencies.** `pnpm fetch` runs against the lockfile into `/opt/pnpm-store`
  (2.6 GB). A job's install clones packages from it into `node_modules`, since both are on
  the same btrfs filesystem.
- **The test images from `check.yml`'s pre-pull step.** These are libsql, postgres, mysql,
  vttestserver, redis and coredns. `skopeo` saves them as `docker load` archives in
  `/opt/test-images` (3.0 GB). A test job's Container start command starts dockerd and
  loads them in the background, while the checkout and install run. The pre-pull step
  then waits for the load. Nothing is pulled at run time. A prebaked `/var/lib/docker`
  can't be shipped this way, because overlay2 whiteouts turn into layer whiteouts when
  the image is built.

The image is 12.3 GB. The one-off build for `0029d511`'s lockfile, measured on Cloudflare:

| part | seconds |
|---|---|
| checkout in the builder | 14 |
| `docker build` (toolchain, test images, `pnpm fetch`) | 168 |
| `docker push` to the account registry | 449 |
| prepare (the driver) | 338 |
| **image ready** | **~970 (16 min)** |

That is a one-off per lockfile. The pilot's 197 commits (177 PR pushes and 20 merges,
over 6.7 days) contain **4 distinct lockfiles**, and so 4 images. 3 of those lockfiles
appear on `main`.

### `0029d511` on `main`: GitHub vs. Effect CI

All numbers come from Cloudflare runs on the bench Worker. Two full runs were made with
the lockfile image, and both were green on all 21 jobs. The table shows the first, made
right after the image build. It compares GitHub run 48556496439 with Effect CI run
`cf_de6ea5a7…`. *Setup* runs from Container start through the install. *Exec* is the
job's steps after the install, timed inside the Container.

| job | GitHub job | GitHub after setup | Effect CI job | setup (start + checkout + install) | exec | result |
|---|---|---|---|---|---|---|
| Static | 134s | 96s | 99s | 17s | 82s | both green |
| Types (Check) | 218s | 165s | 214s | 78s | 136s | both green |
| Types (Deno) | 153s | 110s | 172s | 66s | 106s | both green |
| Types (Tests TS 5.9) | 185s | 132s | 186s | 63s | 123s | both green |
| Types (Tests TS 6.0) | 115s | 85s | 185s | 67s | 118s | both green |
| Types (Alchemy) | 146s | 98s | 152s | 78s | 75s | both green |
| Build | (PRs only) | – | 179s | 66s | 113s | green |
| dprint plugin | 109s | 61s | 126s | 74s | 52s | both green |
| Test (Node) | 315s | 286s | 400s | 92s | 308s | both green |
| Test (Node 24 (platform-node)) | 95s | 67s | 168s | 91s | 77s | both green |
| Test (Node (effect/ui, flush queued)) | 187s | 143s | 234s | 78s | 156s | both green |
| Test (Node (effect/ui, flush first)) | 163s | 133s | 246s | 84s | 163s | both green |
| Test (Node (effect/ui, flush last)) | 188s | 154s | 227s | 81s | 146s | both green |
| Test (Node (effect/ui, flush 1)) | 208s | 174s | 231s | 82s | 150s | both green |
| Test (Deno) | 264s | 237s | 385s | 81s | 304s | both green |
| Test (Deno (effect/ui)) | 191s | 152s | 157s | 30s | 127s | both green |
| Test (Bun) | 246s | 224s | 385s | 93s | 291s | both green |
| Test (Bun (effect/ui)) | 126s | 98s | 187s | 76s | 111s | both green |
| Test (Node 22.19.0 minimum) | 45s | 18s | 86s | 68s | 18s | both green |
| Test (Documentation) | 86s | 32s | 89s | 67s | 21s | both green |
| Test (Browser) | 203s | 165s | 122s | 18s | 104s | both green |

Wall time:

| | wall |
|---|---|
| GitHub | 352s |
| Effect CI, installed-workspace snapshot (before) | 454s |
| Effect CI, lockfile image, run 1 | **400s** |
| Effect CI, lockfile image, run 2 | 556s |

Run 2 (`cf_5b892981…`) is slower because of one job. Test (Deno) waited 76s for a cold
Container, then took 429s in its test step, where run 1 took 299s.

The critical path is Test (Node). Its time is counted from the run's start:

| part | snapshot (before) | lockfile image, run 1 | lockfile image, run 2 |
|---|---|---|---|
| image ready | built once per Dockerfile | 0 (built once per lockfile, above) | 0 |
| shared checkout | 6 | – | – |
| shared `pnpm install` | 24 | – | – |
| snapshot of the installed workspace | 42 | – | – |
| Container start (restore before) | 46 | 59 | 51 |
| checkout in the job's Container | – | 6 | 4 |
| `pnpm install --offline` | – | 26 | 24 |
| dockerd ready (after start, in the background) | – | 2 | 2 |
| test images (pull before; `docker load` in the background now) | 27 | 35 | 32 |
| pre-pull step: waiting on the load | (the pull) | 4 | 6 |
| test step | 308 | 304 | 298 |
| **job ends at** | **454** | **400** | **384** |

Container start depends on whether the 12.3 GB image is already on the host:

| | Containers | start |
|---|---|---|
| run 1, cold hosts | 18 of 21 | 49–65s |
| run 1, warm hosts | 3 of 21 | ~1s |
| run 2, cold hosts | 8 of 21 | 48–76s |
| run 2, warm hosts | 13 of 21 | ~1s |

When a job lands on a warm host, Container start drops to ~1s. Run 2's Types (Check),
for example, took 143s, where GitHub took 218s.

The `docker load` runs during the install, so the two compete. A test job's install
takes 21–26s, where other jobs take 10–15s.

The `ubuntu-latest` jobs are as fast or faster on `standard-4`: Static, Browser, dprint,
Types (Alchemy). The test steps of the 4x8 larger-runner jobs are slower
there: Test (Node) 298–304s vs. 284s, Test (Deno) 299s (run 1) vs. 235s, and Test (Bun)
271–284s vs. 222s. GitHub's job logs show the hardware:

| runner | jobs | machine |
|---|---|---|
| Effect's 4x8 larger runner | Test (Node), Test (Deno), Test (Bun) | 4 vCPU, 8 GB (`Machine Type: 4x8`) |
| Effect's 2x8 larger runner | Test (Documentation) | 2 vCPU, 8 GB (`2x8`) |
| Cloudflare `standard-4` | every job | 4 vCPU, 12 GiB (AMD EPYC 9684X) |

The vCPU count is the same, so it doesn't explain the gap. The logs don't name
the larger runners' CPU model. The difference is per-core speed or contention, not cores, so
the jobs aren't sharded.

### On warm hosts

A Container on a host that doesn't have the 12.3 GB image yet takes 49–76s to start;
on a host that has it, about 1s. Effect's larger runners already have its images
(GitHub's pre-pull step takes 1s), so three runs of `0029d511` back to back
warm the hosts. All were measured on Cloudflare; records are in
[`data/replay/warm/`](./data/replay/warm):

| run | wall time | Container start, p50 / max | jobs started cold (>10s) | result | Container cost |
|---|---|---|---|---|---|
| 1 | 324s | 1s / 56s | 3 | 21/21 green | $0.38 |
| 2 | 378s | 1s / 68s | 2 | 20/21: `Test (Deno)` hit a Postgres testcontainer `HookTimeoutError` (30s) | $0.38 |
| 3 | **343s** | 1s / **2s** | 0 | 21/21 green | $0.37 |
| GitHub | **352s** | – | – | green | 56 runner minutes |

By run 3 no Container started cold, and the run finished 9s ahead of GitHub. The
critical path in all three is `Test (Deno)` (291–309s of test). A cold Container on
the critical path is worth 50–70s, which is why run 2 is slower than run 1.

### Where this differs from `check.yml`

- **Bundle is skipped.** It needs the pull request's base commit. Build runs, though
  GitHub runs it only for pull requests, so a `main` commit has no GitHub time for it.
- **One toolchain image for every job.** It has Node 26.12.1 (default), the latest
  24.x and 22.19.0, pnpm 11.20.0, Deno v2.9.6, Bun 1.4.5, Rust 1.99.0 with
  rustfmt and wasm32, Chromium with its dependencies, and Docker. GitHub installs
  each job's tools in that job.
- **Each job installs offline from the image's store.** Its install links in 10–15s,
  or 21–26s when it competes with the test images' load. GitHub's per-job checkout and
  install take 20–50s.
- **Docker.** Only the test jobs' Containers run dockerd (Debian docker.io 26.1.5), and
  `EFFECT_INTEGRATION_TESTS=1` works (testcontainers: PostgreSQL, MySQL, Vitess and
  others). Their images come from the image's archives (`docker load`, 31–48s in the
  background), not from a registry. The pre-pull step waits 3–7s for the load to
  finish.
- **`tini` is the Containers' init** (GitHub's runners have systemd). With
  `sleep infinity` as PID 1, killed grandchildren stay zombies, and both
  `NodeChildProcessSpawner` "should force kill a process when its scope closes"
  tests fail.
- **4 GB Node heap on the `ubuntu-latest` jobs** (`NODE_OPTIONS=--max-old-space-size=4096`
  on Static, Build, dprint and Browser). That runner has 16 GB, so Node's default heap
  there is 4 GB. On `standard-4` (12 GiB) it is 2.1 GB, and `pnpm jsdocs --check`
  runs out of memory.
- **Every job runs on `standard-4`.** GitHub mixes `ubuntu-latest` (4 vCPU, 16 GB) with
  4x8 and 2x8 larger runners.
- **Jobs run as `runner`** (uid 1001, passwordless sudo, `CI=true`), with no
  `GITHUB_*` variables. Deno and Bun keep the `tee` to `tests.log`, but not the
  PostgreSQL lifecycle capture (`docker events`, the journal), which only feeds a
  diagnostics artifact on failure.
- **A red job doesn't fail its check.** `run.sh` records the exit code and exits 0,
  so every job finishes and reports. Pass or fail is in the JSON, not in Effect
  CI's own result.
- **`CI.image` isn't called.** This Worker runs the workflow itself, not through the
  host's CLI. The driver names the image with `imageName`, as `CI.image` does, over the
  Dockerfile and the files it `COPY`s. A separate Workflow run builds and pushes it, like #541's in-run build, and the
  driver prepares it with the `cf` login. That run's parameters carry a 60-minute
  registry push login.
- **Logs live in KV.** The Workflows API returns only the first kilobyte of a step's
  output, so the Worker stores each job's result line and the last 12 KB of a failed
  job's log in KV (`effect-replay-bench-logs`, 90 days).
- **The overlay's parent is shallow.** The pushed child's parent is the upstream
  commit, sent at depth 1; Artifacts accepts it.

### Cost of one run

Cloudflare Containers bills $0.000020 per vCPU-second, $0.0000025 per GiB-second and
$0.00000007 per GB-second of disk. A `standard-4` costs about $0.000111 a second,
billing all 4 vCPUs the whole time. Busy time is counted from each job's checkout step
to its end:

| | Container-busy | cost |
|---|---|---|
| snapshot (before) | 4,017s | ~$0.45 |
| lockfile image, run 1 | 4,230s | **~$0.47** |
| lockfile image, run 2 | 3,878s | ~$0.43 |
| image build, once per lockfile (builder Container, 632s) | 632s | ~$0.07 |

The estimate leaves out two things:
- idle time between a job finishing and its Container stopping
- the account's monthly included usage

GitHub's run of the same commit used 56 runner-minutes across its 20 jobs.

### The pilot's schedule (dry run, not executed)

`node scripts/replay.ts pilot --speed 10 --dry-run` replays the pilot's pushes and
merges at their real relative times, divided by the speed. Each run starts on schedule
whether or not earlier runs have finished, as on GitHub. It writes
[`data/pilot-schedule.json`](./data/pilot-schedule.json):

| | |
|---|---|
| runs | 197 (177 pushes, 20 merges) from 20 PRs |
| span | 161.5h real (2026-12-03 19:54 → 2026-12-10 13:25); 16.2h at speed 10 |
| gaps between starts | median 53s, min 1s |
| busiest scaled hour | 27 runs |
| peak runs in flight | 22 at our 7.6 min a run (6 on GitHub, unscaled) |
| peak Containers | 440 (20 jobs a run) |
| runs GitHub cancelled (superseded) | 74 |

It waits on supersede-on-Cloudflare. Without it, every superseded push runs in full.
The bench Workflow's concurrency limit (2, in `alchemy.run.ts`) would also need raising.

## What effect-ci would skip

On this week's real pushes, how much of GitHub's work could effect-ci skip? It reuses a check's
result while the files the check read are unchanged
([`trace.ts`](../../packages/ci/src/trace.ts "source"), #555), and on a new push it cancels only
the checks whose inputs changed ([`supersede.ts`](../../packages/ci/src/supersede.ts "source"), #555 and #556, on `main`).
To answer without paying Cloudflare to run every push, each job's reads are traced once, locally,
and the week's diffs are checked against them.

Every number below is labelled with how it was obtained:
- **measured locally:** run in Docker Desktop on a Mac (linux/arm64, a 12 GB VM with 4 GB of swap), each job pinned to 4 cores like `standard-4`
- **measured on GitHub:** from `data/github-check-runs.jsonl.gz`
- **predicted from traces:** read sets traced locally, applied to the git history, nothing run

GitHub ran every job on every push, so each comparison counts the same jobs on the same pushes.

**Headline (predicted from traces).** effect-ci would skip about **a quarter** of the runner time
GitHub spent on this traffic:
- **Reuse:** 25% of the week's runner minutes (26,814 of 107,757) went to jobs whose inputs matched
  a green result GitHub already had.
- **Supersede:** 31% of the minutes GitHub killed in flight (11,411 of 36,234) went to jobs the next
  push didn't change. Those jobs would have kept running.
- **Pilot replay:** replaying the pilot at real push times with both, effect-ci runs 22% fewer runner
  minutes than the same model with nothing reusable. Splitting the test jobs per vitest project
  takes that to 25%.

Every job that `check.yml` runs is traced, Bun and Build included. Only Bundle isn't, so it always runs.

The ceiling is Effect's shape, not the cache. Most pushes touch `packages/effect`, and most jobs
read it. Static reads 17,179 files, and Types (Check) reads 1,495 of the 1,497 `src` files. Those jobs rerun on
nearly every push.

### How

1. **Trace each job once (measured locally).**
   [`scripts/trace-jobs.ts`](./scripts/trace-jobs.ts "source") runs each of the 21 jobs of
   [`.agents/ci.ts`](./.agents/ci.ts "source") once, at
   [`e9c5f235`](https://github.com/Effect-TS/effect/commit/e9c5f23545b6f5e583fd238e789525a6d5659ed3).
   That `main` commit is the base of 26 pilot pushes (PRs 11756 and 11748).
   - The jobs run in a linux/arm64 Container built from [`trace/Dockerfile`](./trace/Dockerfile "source").
     It is the replay's toolchain with arm64 downloads. `effect-ci-trace` was built for linux-arm64
     from `packages/trace` at #561, since only darwin-arm64 and linux-x64 binaries ship. Since #561,
     a folder a command makes counts as a write, and Bun is traced with seccomp.
   - `localhost` resolves to `127.0.0.1` only, as on GitHub's Ubuntu runners. Docker also maps it to
     `::1`, where Vite's dev server listens, so the UI suites' `HtmlServerVite` tests fail to connect.
   - Each job starts from a fresh copy of the installed checkout. Its pre-pull step and the install
     run untraced.
   - testcontainers talks to a dockerd inside the Container, as on Cloudflare.
   - [`trace/inputs.mjs`](./trace/inputs.mjs "source") keeps what `tracedInputs` keeps:
     repo-relative files read and folders listed, minus what the job wrote, `.git` and
     `node_modules`. The lockfile stands in for `node_modules`.
2. **Predict (predicted from traces).** [`scripts/predict-skips.ts`](./scripts/predict-skips.ts "source")
   fingerprints each job's inputs at every commit of the week, from a blob-less clone:
   - the blob id of every file the job read, or "missing" for a file it probed that wasn't there
   - the entries of every folder it listed
   - for a job that read installed dependencies, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and
     `patches/`
   - for every job, `check.yml` and `.github/actions`

   Two commits with the same fingerprint are exactly the pair `supersede.ts` `changedInput` calls
   unchanged. The read sets from `e9c5f235` stand in for every commit's.
   Durations are GitHub's, from the job's own run of that commit.

```sh
docker build --platform linux/arm64 -t effect-replay-trace:arm64 <dir with trace/Dockerfile and a linux-arm64 effect-ci-trace>
node scripts/trace-jobs.ts e9c5f23545b6f5e583fd238e789525a6d5659ed3                     # every job → data/traces/e9c5f23545b6/
node scripts/trace-jobs.ts e9c5f23545b6f5e583fd238e789525a6d5659ed3 --projects node     # L3: one run per vitest project (deno, bun too)
node scripts/trace-jobs.ts pack data/traces/e9c5f23545b6                                # → data/traces/e9c5f23545b6.jsonl.gz
node scripts/predict-skips.ts data/traces/e9c5f23545b6.jsonl.gz <blob-less clone> --split \
  --compare data/traces/7b24e0ef53c2.jsonl.gz --predictions data/predictions.json > data/skips.json
node scripts/skips-tables.ts data/skips.json data/traces/e9c5f23545b6.jsonl.gz          # the tables below
```

The blob-less clone needs every commit of the week, including force-pushed PR heads: fetch them by
SHA (`git fetch --filter=blob:none origin <sha>...`).

[`data/skips.json`](./data/skips.json) holds every number below. [`data/predictions.json`](./data/predictions.json)
lists each pilot commit with its GitHub run and each job's decision at L2 and L3:
`reuse` (an earlier result holds), `keep` (in flight on the previous push, inputs unchanged) or
`run`.

### Read sets (measured locally)

| job | traced run | files read | folders listed |
|---|---:|---:|---:|
| Static | 100s | 17,179 | 667 |
| Types (Check) | 275s | 4,931 | 557 |
| Types (Deno) | 105s | 5,514 | 528 |
| Types (Tests TS 5.9) / 6.0 | 110s / 126s | 2,110 | 139 |
| Types (Alchemy) | 123s | 2,453 | 235 |
| Build | 98s | 6,673 | 235 |
| dprint plugin | 37s | 1,267 | 83 |
| Test (Node) | 329s | 4,180 | 636 |
| Test (Node 24 (platform-node)) | 143s | 1,132 | 90 |
| Test (Node (effect/ui, flush …)), each of 4 | 122–170s | 2,371 | 640 |
| Test (Deno) | 331s | 6,139 | 638 |
| Test (Deno (effect/ui)) | 170s | 4,837 | 495 |
| Test (Bun) | 209s | 18,095 | 638 |
| Test (Bun (effect/ui)) | 107s | 4,184 | 57 |
| Test (Node 22.19.0 minimum) | 21s | 1,065 | 90 |
| Test (Documentation) | 31s | 2,245 | 241 |
| Test (Browser) | 94s | 1,492 | 121 |

Every job passed under the tracer, and so did the 132 per-project runs for L3 (47 Node, 42 Deno, 43 Bun).

| gap | before #561 | now |
|---|---|---|
| Build | killed for memory at 7.0 GB in an 8 GB VM: always runs | traced in a 12 GB VM with 4 GB of swap; the Container peaked at 10.5 GiB. At 12 GB without swap it was killed again |
| Bun | fspy saw 3,446 files for Test (Bun) and 1,810 for `Test (Bun) [effect]`, which read `test/Config.test.ts` but not `src/Config.ts`, its import. Each Bun job borrowed its Node twin's reads | seccomp traces Bun's own syscalls: 18,095 and 10,446 files, `src/Config.ts` among them. No borrowing |
| Folders a job creates | counted as inputs: dprint plugin's cargo `target/…/out` (131 folders listed) | writes: dprint plugin lists 83 folders, and the spot-check hits |
| Bundle | untraced: always runs | the same: the replay skips it because it needs the PR's base |

Most of Bun's extra reads are probes of paths that don't exist. While it resolves a test file, Bun
stats `<root>/workspace/repository/<file>` and its `.js`, `.ts`, `.json`… variants (strace shows the
same calls untraced). For Test (Bun), 10,558 of the 18,095 files are these. They're inputs that are
"missing" on every commit, so they never change a decision.

Reads through pnpm's `node_modules` links: a workspace package reached as `node_modules/effect/…`
looks like an installed dependency to `tracedInputs`. Every such file was also read at its real
path, so no input was lost here. `inputs.mjs` follows the links anyway.

### Are the read sets stable? (measured locally)

Eight jobs were traced again at [`7b24e0ef`](https://github.com/Effect-TS/effect/commit/7b24e0ef53c214c15981e371325b8d10961a5e71),
PR 11528's last push. That is four days earlier, 496 files away, off a different base.
(dprint plugin didn't exist there yet.) These eight were traced before #561. At `e9c5f235` the fixed
tracer reads the same files for five of them. Test (Node), Test (Browser) and Test (Deno (effect/ui))
differ only in randomly named temp folders the tests probe and delete (`.schema-aot-…-0OBGfc/`,
`.hot-tmp-YIWxg8/`): 1,004, 148 and 30 paths that exist on neither commit.

| job | files read (`e9c5f235` / `7b24e0ef`) | only at one | Jaccard | consecutive-push decisions that agree |
|---|---:|---:|---:|---:|
| Static | 17,179 / 17,132 | 112 / 65 | 0.990 | 157/157 |
| Types (Check) | 4,931 / 4,899 | 33 / 1 | 0.993 | 157/157 |
| Types (Tests TS 5.9) | 2,110 / 2,096 | 15 / 1 | 0.992 | 157/157 |
| Test (Node) | 4,180 / 4,194 | 511 / 525 | 0.780 | 157/157 |
| Test (Node 24 (platform-node)) | 1,132 / 1,126 | 6 / 0 | 0.995 | 157/157 |
| Test (Deno (effect/ui)) | 4,837 / 4,772 | 73 / 8 | 0.983 | 157/157 |
| Test (Documentation) | 2,245 / 2,233 | 13 / 1 | 0.994 | 157/157 |
| Test (Browser) | 1,492 / 1,458 | 109 / 75 | 0.883 | 154/157 |

Either commit's read sets give the same reuse decision for 1,253 of the pilot's 1,256 job ×
consecutive-push pairs. Test (Node)'s two read sets differ by about 500 files, yet decide every pair
the same way: the files that differ aren't the ones the pilot changed. The prediction isn't
sensitive to which commit was traced.

### L2a: supersede by inputs (predicted from traces)

When a newer push arrived, GitHub cancelled the whole run. effect-ci cancels a job only if the push
changed what the job read.

| GitHub cancelled a PR run because a newer push arrived | pilot | whole week |
|---|---:|---:|
| cancelled runs | 74 | 691 |
| jobs killed in flight | 760 | 8,845 |
| **…the new push didn't change their inputs: they keep running** | **169 (22%)** | **2,417 (27%)** |
| runner minutes those killed jobs had used (measured on GitHub) | 4,093 | 36,234 |
| **…not thrown away** | **1,020 (25%)** | **11,411 (31%)** |
| jobs in those runs that had already finished green | 773 | 6,052 |
| …still valid for the new push | 165 (21%) | 1,900 (31%) |
| …their runner minutes | 366 of 1,982 | 4,249 of 15,333 |

### L2b: reuse by inputs (predicted from traces)

Each job GitHub ran is checked for an earlier green result on any branch with the same inputs.
That includes jobs that finished inside runs GitHub later cancelled. Only GitHub's own green
results count, so this is what GitHub could have skipped with effect-ci's cache.

| every job GitHub ran | pilot (197 runs) | whole week (1,681 runs) |
|---|---:|---:|
| jobs | 4,259 | 35,729 |
| **an earlier green result still holds** | **995 (23%)** | **8,671 (24%)** |
| GitHub runner minutes | 14,113 | 107,757 |
| **…on jobs that didn't need to run** | **3,256 (23%)** | **26,814 (25%)** |

| job (whole week) | hit rate | runner minutes skipped |
|---|---:|---:|
| dprint plugin | 98% | 1,885 of 1,929 |
| Test (Node 22.19.0 minimum) | 69% | 2,228 of 2,855 |
| Test (Node 24 (platform-node)) | 63% | 3,668 of 5,147 |
| Test (Bun) | 45% | 3,709 of 7,479 |
| Test (Node) | 44% | 3,785 of 7,954 |
| Test (Browser) | 28% | 1,307 of 4,352 |
| Test (Bun (effect/ui)) | 25% | 1,274 of 5,005 |
| Test (Node (effect/ui, flush …)), each of 4 | 20% | ~1,150 of ~5,500 |
| Types (Tests TS 5.9) / 6.0 | 17% | ~780 of ~4,400 |
| Test (Documentation) | 16% | 371 of 2,462 |
| Types (Alchemy) | 15% | 527 of 3,449 |
| Build | 14% | 517 of 3,896 |
| Test (Deno (effect/ui)) | 7% | 284 of 5,026 |
| Types (Check) | 6% | 326 of 5,023 |
| Test (Deno) | 6% | 417 of 7,673 |
| Types (Deno) | 5% | 224 of 4,270 |
| Static | 4% | 144 of 3,201 |
| Bundle | untraced | 0 of 6,973 |

Bun's real read sets barely move its numbers. Test (Bun) borrowing Test (Node)'s reads predicted 44%
and 3,670 minutes; traced, it's 45% and 3,709. Test (Bun (effect/ui)) goes from 21% to 25%: its
borrowed inputs (its own 1,189 files plus flush 1's 2,371) changed on more pushes than what it really reads.

Why a job reruns between two consecutive pushes of a pilot PR (157 pairs):

| job | inputs unchanged | a file it read changed | a folder it listed gained or lost a file | lockfile |
|---|---:|---:|---:|---:|
| dprint plugin | 150 | 1 | 4 | 2 |
| Test (Node 24 (platform-node)) | 95 | 58 | 2 | 2 |
| Test (Bun) | 86 | 67 | 2 | 2 |
| Test (Node) | 84 | 69 | 2 | 2 |
| Test (Node (effect/ui, flush 1)) | 33 | 122 | 0 | 2 |
| Types (Tests TS 5.9) | 20 | 135 | 0 | 2 |
| Build | 16 | 139 | 0 | 2 |
| Types (Check) | 2 | 153 | 0 | 2 |
| Static | 1 | 154 | 0 | 2 |

No pair changed `check.yml`. Deno reads the whole workspace (6,141 files for Test (Deno), even with
the UI suites off), so its jobs rerun almost always.

### L2c: a merge commit on `main` reuses the PR's results (predicted from traces)

| 183 merged PRs with a green PR run | |
|---|---:|
| merge commit has the same **tree** as the PR's last green head | 22 |
| **every traced job's inputs match one of the PR's green results** (Bundle still runs) | **45** |
| jobs on those merge commits | 3,500 |
| …reusable from the PR | 659 (19%) |
| …reusable from the PR or an earlier green run on `main` | 896 (26%) |
| GitHub runner minutes on those `main` jobs that reuse would skip | 1,552 of 5,662 (27%) |

Reuse by inputs doubles tree reuse, from 22 to 45 merges. Most merges still differ from the PR in
`packages/effect`, because `main` moves about 25 merges a day. A merge queue, which checks the
rebased commit before it lands, is still what makes the run on `main` unnecessary.

### L2 and L3: the pilot replayed at real push times (predicted from traces)

The pilot's 197 runs are replayed in push order, at their real times:
- A job reuses a green result whose inputs match, or keeps running from the previous push if that
  push didn't change its inputs. Otherwise it runs, for GitHub's duration of that job on that
  commit.
- An in-flight job is cancelled only when a newer push changes its inputs. `main` never cancels.
- The store holds GitHub's green results for commits outside the pilot, and the replay's own
  results for the pilot's commits.

L3 splits Test (Node), Test (Deno) and Test (Bun) into one check per vitest project, using the
projects `vitest list` reports: 47 on Node, 42 on Deno, 43 on Bun. Each project was traced on its
own (`--project`). Its share of the job's time comes from its traced run. Each split check pays a
30s setup, which is what GitHub's checkout, install and pre-pull took for these jobs on
`0029d511` (22–29s).

| the pilot's 197 runs | checks | reused | kept running | ran | runner minutes |
|---|---:|---:|---:|---:|---:|
| GitHub (measured on GitHub) | 4,259 | – | – | 4,259 | 14,113 |
| the same model, nothing reusable | 4,259 | 0 | 0 | 4,259 | 12,325 |
| **L2: whole jobs** | 4,259 | 1,025 | 13 | 3,221 | **9,552 (−22%)** |
| L3: a check per vitest project, each in its own Container | 29,285 | 14,866 | 12 | 14,407 | 14,875 (+21%) |
| **L3: a check per vitest project, the changed ones run together** | 29,285 | 14,867 | 11 | 14,407 | **9,279 (−25%)** |

The model with nothing reusable comes in under GitHub because it starts every job at push time.
GitHub queued jobs (33 min at p90), so more of them were still running when the next push
cancelled them. The reductions are measured against the model, so its own error cancels out.

| test job | L2: whole job reused or kept | L3: project checks reused or kept | runner minutes, L2 → L3 |
|---|---:|---:|---:|
| Test (Node) | 95/194 (49%) | 7,239/9,118 (79%) | 482 → 321 |
| Test (Bun) | 98/194 (51%) | 6,630/8,342 (79%) | 435 → 285 |
| Test (Deno) | 4/194 (2%) | 168/8,148 (2%) | 854 → 892 |

Splitting finer works where a job reads only what its tests import, which is how Node and Bun
behave. It cuts their minutes by a third. The `effect` project still reruns on most pushes, and
every Node project lists the same 83 workspace folders from the vitest config, so a new file anywhere
reruns them all. Deno gains nothing. A Container per project costs more than it saves: 132 setups
instead of 3.

### Spot-check: the trace cache on real pushes (measured locally)

[PR 11756](https://github.com/Effect-TS/effect/pull/11756)'s pushes 19, 20 and 21 ran in order
through effect-ci's own trace cache:
- [`trace/spotcheck.mjs`](./trace/spotcheck.mjs "source") runs `trace.ts` from `main`, as
  `traceExec` does. A stored record whose inputs all match is a hit, and the job doesn't run.
  Otherwise the job runs under `effect-ci-trace` and its record is stored.
- Each job gets a fresh installed checkout of its commit, as a Cloudflare Container would. The
  cache folder carries over from push to push, like a host's shared store.
- Seven jobs were chosen for a mix of predicted hits and misses: the six of the first spot-check,
  plus Test (Bun (effect/ui)) to put Bun through the cache.
- Push 20 merges `main` into the branch (125 files). Push 21 changes 4 files under `packages/effect/src/cluster`.

Results are in [`data/spotcheck.json`](./data/spotcheck.json).

| job | push 20: predicted → actual | push 21: predicted → actual | why it reran (from the cache) |
|---|---|---|---|
| Types (Tests TS 6.0) | miss → **miss** (79s) | miss → **miss** (78s) | `src/Context.ts`, then `src/cluster/RunnerStorage.ts` |
| Test (Node 22.19.0 minimum) | miss → **miss** (16s) | miss → **miss** (16s) | same |
| Test (Documentation) | miss → **miss** (23s) | miss → **miss** (20s) | same |
| Test (Node (effect/ui, flush 1)) | miss → **miss** (127s) | hit → **hit** (0.5s) | `src/Context.ts` |
| Test (Browser) | miss → **miss** (87s) | hit → **hit** (0s) | `src/Context.ts` |
| dprint plugin | miss → **miss** (34s) | hit → **hit** (2.3s) | `pnpm-lock.yaml` |
| Test (Bun (effect/ui)) | miss → **miss** (103s) | hit → **hit** (0.6s) | `src/Context.ts` |

All 14 decisions match. The predicted hits really skipped, and the predicted misses really ran,
for the reason the cache gave.

The first spot-check, before #561, matched 11 of 12. dprint plugin missed on push 21 because cargo's
build scripts make `target/…/out` folders and then open them. `effect-ci-trace` dropped `Mkdir`, so
`recordRun` kept those folders as inputs, and a fresh checkout never has them. Now they're writes,
and a hit makes them again. Test (Bun (effect/ui)) shows the other half of #561. At `e9c5f235` it
reads 4,184 files traced with seccomp, where fspy saw 1,189. Through the cache, it hits and misses
where those reads predict.

## The week on the docs homepage

[`scripts/effect-week.ts`](./scripts/effect-week.ts "source") writes `apps/docs/src/effect-week.json`,
which the docs homepage quotes: merges verified before they land, GitHub vs Effect CI. It holds
every push of the pilot's 20 PRs and their merge commits at its real time, on both sides.

| | source |
|---|---|
| GitHub: each run's jobs, queue, start, end, cancellation | measured on GitHub (`data/github-check-runs.jsonl.gz`) |
| Effect CI: each job's duration | measured on Cloudflare, median per job of the green lockfile-image runs (`data/replay/warm`: runs 1 and 3; run 2 had a red Deno job); Bundle isn't replayed and uses GitHub's median |
| Effect CI: each job's pass or fail | GitHub's conclusion for that commit; green when GitHub never finished the job |
| Effect CI: `run`, `reuse` or `keep` per commit and job | predicted from traced read sets (`data/predictions.json`, level `L2`: GitHub's job shape) |
| Effect CI: supersede | a push cancels only the in-flight jobs it doesn't keep; `main` never cancels |
| Effect CI: merges | the merge queue verifies each merge commit at its real merge time, before it lands; no run on `main` afterwards |

GitHub cancelled three pilot commits (two merges, one push) before any job started, so nothing
predicts them: Effect CI runs that event's usual checks for them. Without `data/predictions.json`, every job runs and every in-flight job is cancelled.

```sh
node scripts/effect-week.ts > ../../apps/docs/src/effect-week.json
```

## Status

- [x] GitHub baseline for the week
- [x] Pilot selection
- [x] Effect's `Check` translated to Effect CI, one check per GitHub job, fanned out across `standard-4` Containers
- [x] One commit green on Effect CI, compared job by job with GitHub
- [x] Lockfile-keyed image: offline install and test images baked in, one Container per job, no snapshots
- [x] Pilot schedule (dry run)
- [x] What effect-ci would skip: every job's reads traced locally, reuse and supersede predicted over the week, spot-checked through the trace cache
- [ ] Pilot replay and comparison
