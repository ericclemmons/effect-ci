# Replay a real repository's week of CI

What would a week of [Effect-TS/effect](https://github.com/Effect-TS/effect)'s CI
have looked like on Effect CI? This case study replays real commits, the ones its
contributors and agents actually pushed, and compares them with the GitHub Actions
runs those same commits already had.

There is no fork and no zero-config: Effect's `Check` workflow is translated into a
`.cloudflare/ci` workflow, and each replayed commit is the upstream commit plus
those files, pushed to Cloudflare Artifacts.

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
| runner time | 108,000 minutes (1,800 hours): 63k Namespace `linux-default`, 24k Namespace `linux-small`, 21k `ubuntu-latest` |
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

[`.cloudflare/ci/workflow.ts`](./.cloudflare/ci/workflow.ts "source") is `check.yml`:
each GitHub job or matrix entry is a `CI.check` with its own `standard-4` Container
(4 vCPU, 12 GiB), started from the lockfile's image. There is no shared install and no
snapshot. Each job:

1. does a shallow checkout of the commit from Artifacts
2. runs `pnpm install --offline --frozen-lockfile` against the image's store, which only links
3. runs the job's `run:` steps verbatim, with the job's env and Node version

[`src/worker.ts`](./src/worker.ts "source") runs the jobs side by side in one Workflow
instance, each with its own runner. Each runner's step names are prefixed `<job>/`.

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
Types (Alchemy). The test steps of the `namespace-profile-linux-default` jobs are slower
there: Test (Node) 298–304s vs. 284s, Test (Deno) 299s (run 1) vs. 235s, and Test (Bun)
271–284s vs. 222s. GitHub's job logs show the hardware:

| runner | jobs | machine |
|---|---|---|
| Namespace `linux-default` | Test (Node), Test (Deno), Test (Bun) | 4 vCPU, 8 GB (`Machine Type: 4x8`) |
| Namespace `linux-small` | Test (Documentation) | 2 vCPU, 8 GB (`2x8`) |
| Cloudflare `standard-4` | every job | 4 vCPU, 12 GiB (AMD EPYC 9684X) |

The vCPU count is the same, so it doesn't explain the gap. The logs don't name
Namespace's CPU model. The difference is per-core speed or contention, not cores, so
the jobs aren't sharded.

### On warm hosts

A Container on a host that doesn't have the 12.3 GB image yet takes 49–76s to start;
on a host that has it, about 1s. Namespace runners already have Effect's images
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
  Namespace `linux-small` and `linux-default`.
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

## The week on the docs homepage

[`scripts/effect-week.ts`](./scripts/effect-week.ts "source") writes `apps/docs/src/effect-week.json`,
which the docs homepage replays as "A real week of Effect's CI". Every push of the pilot's 20 PRs
and their merge commits plays at its real time, GitHub above and Effect CI below.

| | source |
|---|---|
| GitHub: each run's jobs, queue, start, end, cancellation | measured on GitHub (`data/github-check-runs.jsonl.gz`) |
| Effect CI: each job's duration | measured on Cloudflare, median per job of the green lockfile-image runs (`data/replay/warm`: runs 1 and 3; run 2 had a red Deno job); Bundle isn't replayed and uses GitHub's median |
| Effect CI: each job's pass or fail | GitHub's conclusion for that commit; green when GitHub never finished the job |
| Effect CI: `run`, `reuse` or `keep` per commit and job | predicted from traced read sets (`data/predictions.json`, level `L2`: GitHub's job shape) |
| Effect CI: supersede | a push cancels only the in-flight jobs it doesn't keep; `main` never cancels |
| Effect CI: merges | the merge queue verifies each merge commit at its real merge time, before it lands; no run on `main` afterwards |

Without `data/predictions.json`, every job runs and every in-flight job is cancelled, and the page
says "prediction pending". Quiet stretches longer than 4 minutes are shortened in playback.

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
- [ ] Pilot replay and comparison
