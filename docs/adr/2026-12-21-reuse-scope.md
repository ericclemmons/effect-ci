# Where a host run's check reuses a pass from

Status: accepted (2026-12-21, DOG-1). Changed on 2026-12-28: a pass belongs to the content the check read,
so branches share passes before they land. The scenes in `apps/effect-ci/domain/reuse` say the rule now. What is
below still holds for a check that is given a secret, asks for an approval, or comes after one of those, and for
receipts.

A host check is reused when an earlier pass's inputs are unchanged. **Where** that pass may come
from depends on the branch:

| This run is on | It reuses passes from | Its own passes are visible to |
|---|---|---|
| a branch | that branch's earlier runs, and main | that branch, and the merge queue when that branch's files land |
| main | main | main, and every branch |
| the merge queue (main's candidate) | its own candidate, earlier candidates that landed, and the push runs of the branch whose files it has (`pushedResult`) | main once it lands |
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

## Why one branch never reused another branch's pass

On 2026-12-28 Eric chose to share them: many agents work on the same files, and what ran on the host is trusted.
The price is the forged pass named here: it now counts for every branch, not only when its own lands.

- **Main's trust:** an unlanded run's receipts never count for main or a deploy. The queue does take a
  branch's pass when that branch's files land and nothing the check read changed since (2026-12-22): someone
  who can push could fake one. Never for a check with a secret or an approval.
- **Isolation between branches:** one branch's run (its CI definition, its environment) can't
  vouch for another's.
- **Small cost:** a new branch's commit with the same tree as another unlanded branch is rare.
  Measured: dogfood/noop-2 had the same tree as dogfood/after-8 and ran in full, $0.036.
  - A branch off landed main reuses main's passes.
  - A new commit on the same branch with the same tree reuses every traced check.

Eric chose `new-branch: reuse` on 2026-12-21. A check with no attempt on its branch takes main's last
one (`mainResult`) when all of this holds:

- It passed in main's own push run of a commit the host landed.
- The image is the same, the branch changed nothing it read, and the variables it read (the branch or
  the commit, say) have the same values.
- It is granted no secret, so it can't have shipped something, and it asks for no approval.

The branch only reads main's records. A step can't act on its branch unseen: the variables that say
what started the run are hidden from commands and ci.ts until the step asks for them (#1026).

## Known gap

An untraced check has no receipt, because its reads are unknown. A new branch off main therefore
always reruns this repo's `test` and `oracles`, about 70% of a push's CPU, even when main passed
them on the same files. A receipt keyed by the whole tree isn't built: the check may have read the
commit itself.
