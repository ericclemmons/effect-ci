# Source Git oracle: required executor fields

Evidence for the oracle repair on 2026-12-08, based on commit
`9587f9e4f6a824fc4ce732a16b09f8f85da3f309`. Existing worktree edits are retained.
This record concerns the four gaps left after Effect lint hardening, not a
before/after claim about that hardening. The earlier overlapping 160/160 run
is excluded from the evidence.

## Contract and design

The adopted **the committed diff** law is unchanged: a clean checkout and
resolvable comparison return the committed paths and revisions. Its authority
is SOURCE.md § changes and the existing Git acceptance tests cited in the oracle.
`CommandExecutionRequest` in src/index.ts requires workflowId and stepId strings,
an options object, and an onOutput function. A conforming host may validate
that envelope before executing a command. No exact internal step name, options
contents, callback identity, or new metadata promise is adopted here.

Three gaps in `changes` triggered the design-grammar workflow before edits.
The preservation relation is **named laws**, at the returned report and unchanged
repository checkpoints; the model and all existing laws/calibrations stay fixed.
The parts retain their jobs: trees predict paths, the graph predicts allowed
merge bases, and checkout/head/dirt decide whether evidence is known. The new
executor choice supplies another legal host. It does not enter the model.

The selected design adds a validating host to the existing driver. Both routes
run real Git through a real workflow. A separate request oracle would require
new promises to pin particular metadata values. Replacing the default host
would lose its integration coverage. Keeping both costs one grammar axis and
two constructed histories; no original history is removed. No model
simplification or formal state-model check was performed.

The validating executor reports its failures through Effect. Production handles
them and returns SourceChanges; the existing check alone judges that report.
This turns a missing callback into a reproducible wrong-result witness even
though the default host can also produce an uncaught callback error.

## Controlled evidence

All oracle runs use seed `20261205` and `oracle-gaps`, never Vitest alone.
Neither source nor fixtures were edited during a run. Local artifacts are in
`/tmp/source-oracle-gaps.NOW5Ks`.

- Probe: `node /tmp/source-oracle-gaps.NOW5Ks/probe.mjs` from the repository root.
  A real two-commit repository returns known paths `[a]` with a complete request.
  Dropping each field at the executor boundary yields unknown/unavailable (4/4
  focused removals). This is a witness, not a production failure-rate estimate.
- Fresh partial baseline `a02cf00db451`: 322 passing tests; all four gaps
  reproduced. The first three survive; the callback removal is a setup failure.
- Strengthened partial run `fc19a7ac4ef6`: 329 passing tests; all four mutants
  rejected at the report checkpoint by **the committed diff**, on constructed
  history `validated executor reads a committed diff`. Zero gaps or crashes
  counted as kills. This is strengthening over passing production, so no
  production RED/fix claim is made.
- Calibration `valid host loses the committed diff` corrupts the returned
  report to unknown and is rejected by that same law. Existing calibrations
  remain passing.
- Full run `5237a361bdb0`: all 424 tests passed across three oracle files;
  157/157 mutants rejected by laws on reproducible routes, zero gaps, zero
  crashed-production results. All four motivating keys match the controlled
  baseline and are killed. There are no remaining gap-specific contract questions.
- Package typecheck passed. `pnpm lint` passed its two validation smoke tests and
  all 84 Effect projects. The source/workspace acceptance tests passed 10/10.

The source SHA-256 stayed
`6db4d695294a3dcbd556b759bd3d71d3b81f123a876367fdcbe770c6b8058a24`.
The oracle before repair was
`bb2e4c4c680482f6aaab2b4614c7a77a0583386df1ba4c9c6bf7a43be3d59c54`;
after repair it is
`87bd7835a64260719c83a683d52023ec6802d541733561d1b7e91dcba65ca38c`.

Full rerun from packages/ci:
`pnpm exec oracle-gaps --package . --source src/source-changes.ts --config vitest.oracle.config.ts --seed 20261205 --out <unique-directory>`.
Add `--only source-changes.ts:M128,source-changes.ts:M129,source-changes.ts:M130,source-changes.ts:M131`
for the focused comparison. Stop a warm daemon after use.

## Reach and controls

The focused fixed-seed campaign has 13 constructed and 15 generated histories.
Counting each constructed history once, reach is: known 11, unknown 17, merge
base after a merge 2, two merge bases 1, squash 1, rebase 2, reset 2, untracked
file 5, ignored file 1, shallow clone 3, SHA-256 6, injection 1, odd names 5,
Git reference 16, local executor 21, validated known 1, validated unknown 6.
The generated sample alone reaches validated-known 0/15; the constructed
witness is essential. No production bug prevalence is inferred from these counts.

Reconstruction preserves all prior Git examples. Ablation of the new host
choice recovers the fresh baseline gaps. Range adds both executor choices to
all existing bounded histories (up to 10 actions); dirty and clean comparisons
are constructed separately. An executor tag outside `local | validated` is a
nearby invalid grammar value; fast-check's finite arbitrary rejects it. The
framework validates both new constructed histories against that arbitrary.

ORC-001–007 are supported by the unchanged authority/model/check, public return
observations, grammar controls, calibration, and fixed/random campaigns above.
ORC-008 does not trigger: no model state is changed. ORC-009 adds no abstraction:
executor is the existing host concept. ORC-010 retains temporary-repository
cleanup; the added synchronous child is bounded and collected before observation.
ORC-011 does not trigger: there is no newly identified shared model/production
semantic fault. ORC-012 is this record. ORC-013 uses clean vs dirty validating-host
witnesses. ORC-014's new premise is deliberately limited to the validating
in-process host; the default local host still runs, but this is not evidence
for a specific remote provider. ORC-015 reaches every declared state.
ORC-016 retains oracleProperty-only registration.

Limits remain submodules, symlinks, and line-level content merges. Exact metadata
values and remote-provider integration are not established by this repair.

## Exact motivating keys

- `source-changes.ts:M128`: `src/source-changes.ts#changes:field-drop:const result = yield * options . executor . execute ( { workspace , command , workflowId : options . workflowId , stepId : "$source-changes" , options : { } , onOutput : ( ) => { } } )~3` — survived → killed by **the committed diff**.
- `source-changes.ts:M129`: `src/source-changes.ts#changes:field-drop:const result = yield * options . executor . execute ( { workspace , command , workflowId : options . workflowId , stepId : "$source-changes" , options : { } , onOutput : ( ) => { } } )~4` — survived → killed by **the committed diff**.
- `source-changes.ts:M130`: `src/source-changes.ts#changes:field-drop:const result = yield * options . executor . execute ( { workspace , command , workflowId : options . workflowId , stepId : "$source-changes" , options : { } , onOutput : ( ) => { } } )~5` — survived → killed by **the committed diff**.
- `source-changes.ts:M131`: `src/source-changes.ts#onOutput:field-drop:const result = yield * options . executor . execute ( { workspace , command , workflowId : options . workflowId , stepId : "$source-changes" , options : { } , onOutput : ( ) => { } } )` — setup-error → killed by **the committed diff**.

## Landing validation after updating from main

The branch includes main through `cf600a26`; merge commit
`88518057c2c274780b84295369aa3fc142ae6740` preserves the shared Vite+
nested-spawn matcher and the Effect handler. Run `5237a361bdb0`
revalidated all 424 oracle tests and rejected all 157 mutants with zero gaps.
The source-query source and oracle hashes above are unchanged.

The combined branch passed `pnpm check`. Two newly merged CLI test fixtures
were updated from `checkout()` to `checkout`; the 14 targeted tracing, source
query, and promise-error tests pass. Final CLI typecheck and Effect lint across
84 projects pass. Artifacts: `/tmp/source-oracle-gaps.NOW5Ks/merged-oracles`,
`merged-check.log`, `merged-tests-fixed.log`, and `final-lint.log`.
