# Where a host run's check reuses a pass from

Status: accepted (2026-12-21, DOG-1)

A host check is reused when an earlier pass's inputs are unchanged. **Where** that pass may come
from depends on the branch:

| This run is on | It reuses passes from | Its own passes are visible to |
|---|---|---|
| a branch | that branch's earlier runs, and main | that branch only |
| main | main | main, and every branch |
| the merge queue (main's candidate) | its own candidate, earlier candidates that landed, and main | main once it lands |
| a tag or detached commit | main | nobody |

There are two mechanisms, and the scope is the same for both:

- **Branch coordinator** (`reusedResult`, packages/cloudflare/src/branch-supersede.ts): the
  branch's own earlier attempts.
  - A traced check is reused when none of its reads changed.
  - An untraced check (`trace: false`) is reused only for the same commit: it may
    have read the commit's message, which no file holds.
- **Receipts** (`reuseNamespacesOf`, apps/effect-ci/src/check-receipts.ts): signed by the host for
  each step that passed.
  - A run reads its own branch's namespace and main's, and writes only its own.
  - Main writes only once its commit landed (#708).

## Why one branch never reuses another branch's pass

- **Main's trust:** a pass reaches main only by landing. An unlanded run's receipts never count
  for main or a deploy.
- **Isolation between branches:** one branch's run (its CI definition, its environment) can't
  vouch for another's.
- **Small cost:** a new branch's commit with the same tree as another unlanded branch is rare.
  Measured: dogfood/noop-2 had the same tree as dogfood/after-8 and ran in full, $0.036.
  - A branch off landed main reuses main's passes.
  - A new commit on the same branch with the same tree reuses every traced check.

## Known gap

An untraced check has no receipt, because its reads are unknown. A new branch off main therefore
always reruns this repo's `test` and `oracles`, about 70% of a push's CPU, even when main passed
them on the same files. A receipt keyed by the whole tree isn't built: the check may have read the
commit itself.
