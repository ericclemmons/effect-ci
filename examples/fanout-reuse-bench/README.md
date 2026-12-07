# Fan-out reuse benchmark

What happens to CI when many agents work in parallel and land on `main`?

`bench.ts` creates a real monorepo with a real Git remote. Then N agents each:

- clone it,
- commit until their change passes (broken commits really fail their check),
- and land, one at a time, through a merge queue.

CI runs on every agent commit and on every main commit. A strategy decides whether a check can be skipped:

| strategy | reuses a passing check when… | where evidence lives |
|---|---|---|
| `none` | never (the usual GitHub setup) | — |
| `commit` | the exact same commit already passed | Git notes per commit, pushed to the remote |
| `inputs` | every file the check read is unchanged, on any commit | effect-ci input evidence in a Git notes ref (the real `readInputEvidenceRecords` / `writeInputEvidenceRecords` / `matchesInputEvidence`), newest 20 per check |
| `receipts` | the same rule as `inputs` | a host store, as with host-issued receipts (#501): no shared ref to push, no 20-record cap |

Evidence is signed with Ed25519 and verified before reuse. Checks really run. Their **cost in minutes is nominal**: 4 per package test, 2 for lint and 1 for docs. A whole-repo test costs 4 × packages. So the numbers compare strategies; they don't time this laptop.

```sh
node examples/fanout-reuse-bench/bench.ts                       # 10 agents, every combination
node examples/fanout-reuse-bench/bench.ts --agents 30 --only inputs,receipts --combos per-package/squash
```

## Results (seed 1, 8 packages)

10 agents, 32 agent commits:

| checks | landing | strategy | main skipped | agent skipped | compute min | queue min | notes pushes / lost races |
|---|---|---|---|---|---|---|---|
| per-package | squash | none | 0% | 0% | 1505 | 50 | – |
| | | commit | 0% | 0% | 1505 | 50 | 43 / 76 |
| | | inputs | 79% | 79% | 261 | 33 | 40 / 83 (24 records evicted) |
| | | **receipts** | **80%** | **79%** | **259** | **31** | – |
| per-package | rebase + fast-forward | none | 0% | 0% | 1855 | 90 | – |
| | | commit | 91% | 2% | 1470 | 46 | 42 / 70 |
| | | inputs | 91% | 81% | 263 | 33 | 40 / 76 (23 evicted) |
| | | **receipts** | **91%** | **81%** | **259** | **31** | – |
| whole-repo | squash | none | 0% | 0% | 1505 | 330 | – |
| | | inputs | 42% | 41% | 1133 | 237 | 40 / 112 (30 evicted) |
| | | receipts | 45% | 41% | 1131 | 235 | – |
| whole-repo | rebase + fast-forward | none | 0% | 0% | 1855 | 650 | – |
| | | commit | 91% | 2% | 1470 | 298 | 42 / 110 |
| | | receipts | 91% | 43% | 1131 | 235 | – |

### 30 agents: no result yet

The 30-agent run (`--agents 30 --only inputs,receipts --combos per-package/squash`) stalled before its first row. After about 1h40m, one `git notes add --file -` call from `writeInputEvidenceRecords` was still waiting on stdin, with 0% CPU. A sample showed git blocked in `strbuf_read`: the input had been passed to `execFileSync`, but stdin never reached end-of-file. Small, empty and 300 KB inputs piped through `execFileSync` don't reproduce it. Until it is understood, treat it as a real risk for Git-notes evidence in CI: give the notes calls a timeout. Receipts don't call git, so they can't hit this.

## What it shows

1. **Squash merges defeat commit-keyed reuse completely.** With `commit`, 0% of main's checks are skipped after a squash. A fast-forward queue rescues main (91%), but only because main *is* the agent's commit. Agents still rerun everything (2% skipped).
2. **Keying by what a check read is the big win.** It cuts compute by about 83% (1505 → about 260 minutes) and works for both squash and rebase. An agent's first commit reuses every check its change didn't touch, from main's last run.
3. **Granularity matters as much as storage.** A whole-repo test is invalidated by every landing, so reuse drops to about 42% and compute falls only about 25%. Per-package checks compose across parallel merges: one agent's change to `p3` doesn't invalidate `p5`'s evidence.
4. **A shared Git notes ref is the bottleneck.** At 10 agents, the notes ref lost about 2 races per push, because every agent writes the same ref. The 20-record cap already evicts live evidence. Host receipts get the same reuse with neither problem.

## Limits

- `receipts` is modeled as an in-memory host store. It leaves out network latency and the real host's Access checks, signing route and paging. It shows the storage shape, not the self-host's throughput.
- Check costs are nominal, and agents' changes don't conflict with each other.
- Evidence covers only the files and directory listings each synthetic check reads. Real Vite+ traces also cover configs and the lockfile.

**Recommendation:** use input-keyed evidence, held by the host (receipts), with per-package checks. That combination lets agents fan out on their own compute and lets main skip almost everything that already passed.
