# Owned public failure to proposed repair

## What “arming” means

Arming prepares the deliberately broken incident fixture for **one later test**.
It does not break the running CI host. It does not emit an incident, call a model,
reserve inference budget, or create a repair PR.

Arming writes a persistent permission record for the fixture's exact deployed
version. A later request consumes the fixture's separate one-shot claim.

This is a restriction of the current test fixture, not a rule that Effect CI can
repair only one incident. The fixture deliberately limits this demonstration so
refreshes, concurrent requests and uncertain acknowledgements cannot keep
manufacturing incidents that could start paid repairs. General repeatable
incident handling has not replaced this fixture yet.

| State or action | What happens |
| --- | --- |
| Deployed, unarmed | A request that reaches `/failure` returns 409. No claim or incident is created. |
| Arm | A private Workflow checks enrollment, available admission/writer slots, credential configuration and the approved budget ledger. It then stores an arm tied to the exact source version. |
| Armed, trigger still blocked by Access | The arm remains stored; public callers cannot reach the fixture. No test has run. |
| First eligible GET reaching `/failure` | The source stores its one-shot claim **before** throwing the deliberate uncaught exception. This can produce an Issue and start the enrolled repair chain. |
| Later eligible GETs | Return 410. The source does not replay the exception. |
| Storage or acknowledgement uncertainty | Return 409; do not retry the emission. A stored claim alone does not prove an exception or notification occurred. |
| Source version changes | The old arm does not authorize the new version. Re-arming does not replace an existing arm for a different version. |

There is no disarm/reset API. Repeating arming for the same enrolled version is
idempotent, but it still performs readiness checks. Keeping the Access route
blocked prevents public activation; it does not erase the arm. Do not delete
state or rename the fixture to manufacture another test attempt.

The incident source owns the arm and claim. The main host supplies read-only
readiness; it cannot use arming to dispatch a repair. After a real exception,
Cloudflare Issues and the authenticated receiver supply the event. The host then
checks admission before starting the repair Workflow. Its verifier/writer may
propose an unmerged PR; this flow does not merge or deploy the repair.

Baseline: incident source at `600a0e6`, host readiness at `5a3f88d`, deployed
during [PR #428](https://github.com/ericclemmons/effect-ci/pull/428).
This documentation change proposes no new API or runtime behavior. Failure paths
retain the existing state.

```diff
 PublicIncidentArmWorkflow.run(event, step)
   PublicFailureClaim.arm()
     PublicPipelineReadiness.checkPublicPipeline(version: string)
       receiver enrollment / unused admission and writer / budget readiness
     SQLite transaction → store version-pinned arm; no emission

 PrivateIncidentWorker.fetch(request: Request)
   publicFaultFetch(request: Request, claim: PublicFaultClaim): Promise<Response>
     PublicFailureClaim.claim(): Promise<boolean>
       SQLite transaction → require arm, store claim before exception
     throw deliberate fixture error → Cloudflare Issue → signed notification
       PublicIncidentDispatcher.trigger(event: unknown)
         PublicIncidentRepairWorkflow.run(event, step)
           admitted repair → proposal → verification → unmerged PR
```

[Arming Workflow](../../test/apps/repair-incident/src/worker.ts#symbol=PublicIncidentArmWorkflow "source")

[Durable arm and claim](../../test/apps/repair-incident/src/worker.ts#symbol=PublicFailureClaim "source")

[HTTP eligibility and failure handling](../../test/apps/repair-incident/src/public-fault.ts#symbol=publicFaultFetch "source")

[Host readiness, dispatch and repair ownership](./src/public-incident-repair.ts#symbol=PublicPipelineReadiness "source")

### Current preparation

As of October 29, 2026, the replacement deployment is enrolled but has **not been
armed**, and its public incident trigger remains blocked. No new public incident
or repair PR has been produced there. The approved $7 inference budget is separate
from permission to arm or trigger this fixture; the proposal-only validation
reserved $0.10. Budget reservations are bounds, not a measured invoice.

The receipts below describe earlier executions. They do not establish a fresh
incident-to-PR result on the replacement deployment.

## Historical result: repair verified; final bot-identity check failed

One ordinary public GET returned500 and produced Issue
`52da6a3f-87f0-49cd-865d-c7d7030a169b` with one occurrence. Its authenticated
notification automatically started `public-incident-7a661383b6ee262fb99c597774c25674ba25046989b3a01e4092706614407849`.
The fresh Flue proposal completed, and exact commit
`390e1eb0fb1c29263a3ec329c6db9049b881c66a` passed native Node check
`116806821705` before [PR #4](https://github.com/ericclemmons/effect-ci-private-github-fixture/pull/4)
was created. It remains OPEN and UNMERGED; nothing deployed the repair.

The separate failed `hosted-ci` checkout checks on that PR are not the repair
test. An unenrolled repository accidentally fell through to this host's default
demo pipeline. The host now declines those events before creating a token, check
or Workflow. Installing the App does not enroll every repository in that pipeline;
the separate GitHub Actions runner keeps its own routing.

The automatic repair Workflow then **errored** during final PR identity validation:
the App had been renamed to `effect-ci`. Historical PR3
and new PR4 have the same bot ID `334321206`, and the native check belongs to
the same App `5089816`; the stale login comparison was wrong. The failed history
and failed permanent writer slot are retained, not reset or relabeled complete.
The SAME lifetime ledger advanced once: six ten-cent reservations,60c reserved,
640c authorization remaining, three of four host calls used. These are reservation
bounds, not a measured invoice.

The approved reconciliation implementation reads this SAME existing branch/PR
and native check with repository-only Contents/PR/Checks READ tokens, revoked in
`finally`. It cannot create a missing branch/PR, execute Node, call a model or
change the failed slot. It appends a separate receipt and updates only the existing
Slack card at sequence4. Missing/ambiguous card state cannot post another root.
Native reconciliation completed in `coverage-public-pr-reconciliation-20261015-1`,
two checkpoints/one attempt each/zero retries. It preserved the original failure
and updated the SAME Slack timestamp `1792123875.343789`. App source
`0573977be607652b504d92073567c903c585c96e` deployed as
`0903a743-0e16-49e1-b614-0e6bf0521b0b`, preserving all24 exports/19 bindings,
secrets, image and producer/agent/receiver/production allocations. This is a
completed **operator reconciliation**, not a clean successful automatic Workflow
or a second automatic run.

Read-only acceptance (existing Cloudflare CLI/GitHub sessions):

```sh
node examples/flue-repair/verify-public.ts
```

It rechecks the real GET occurrence/version, authentic capture digest/counterpart,
fresh Flue history and retained six-reservation ledger, exact native check before
the PR, one-file diff, OPEN/UNMERGED state, and separate same-card reconciliation.
It never emits, dispatches, infers, writes code/PRs, reruns Node, merges or deploys.

The operator created ONE instance of the existing `effect-ci-owned-repair-verification`
Workflow with raw body `{instance_id:"coverage-public-pr-reconciliation-20261015-1",params:{mode:"reconcile-public-pr"}}`.
Do not dispatch it again; use the read-only acceptance command above.
This explicitly operator-authorized reconciliation is not event activation proof.
No new resources, bindings, container image or permission scope are needed.
Normal Workflow/RPC/SQLite metering applies; there is no AI spend. Preserve all
histories and receipts for safe stop; do not reset/replay the public source or
rerun an uncertain reconciliation checkpoint.

## Approved test preparation (historical)

Eric explicitly approved ONE fresh bounded end-to-end public-error test after
the event-routing correction. It uses `owned-public-health-500-v2`, preserves the
consumed v1 namespace/Issue/capture/history, and uses the SAME lifetime ledger,
host call allowance and permanent public admission/writer slots. No slot is reset.
Readiness now refuses an occupied admission or writer slot before arming.

The receiver sends a canonical private `trigger({type:"observability_issue",
admissionId})` event. The host validates the event and re-reads immutable admission
before selecting the repair Workflow. Raw HTTP JSON or a matching-looking event
does not grant repair authority. Arbitrary Hono error events are not enrolled by
this fixed owned policy yet; adding a `.trigger` method is not blanket permission.

The source remained unarmed until its exact version/source was enrolled,
resources and ledger are independently read, current approved model pricing is
verified, and a create-only private intent records this one authorized attempt.
The repair PR must remain OPEN and UNMERGED; no repair is deployed.

## Previous v1 run

This is connected host source, **not yet native end-to-end proof**. The receiver
enrollment is version-pinned. The one genuine public exception reached WOBS and
authenticated capture, but title admission stopped before a proposal Workflow
or new inference. The [receiver guide](../../test/apps/repair-events/PUBLIC-ACTIVATION.md)
records the failed boundary and exact token-masking regression. Historical
operator-driven repairs remain unchanged and unmerged. Do not replay this event
or call its capture an automatic-repair success.

Private bootstrap deployments from exact merged `b1a91ee07650c9b3f1d2e21e584d5620619f09a6`
were independently verified: receiver `092e6d05-131e-428a-9c1e-707fb34af1c7`, agent
`bade956c-d460-4d45-ae30-0a7b0ef0b1c1`, App `67f2e868-1736-4dcd-ab80-47522cb56a6c`.
All previous binding identities/secrets/exports and the committed demo allocation
were preserved. The final source version and enrollment are documented in the
[receiver guide](../../test/apps/repair-events/PUBLIC-ACTIVATION.md). These deployments alone
are not automatic incident/proposal evidence.

## Authority and ordering

An authenticated receiver outbox calls private `PublicIncidentDispatcher`. It
re-reads immutable admission before creating `PublicIncidentRepairWorkflow` with
the same deterministic ID. The Workflow checks admission again and requires an
acknowledged Slack card before starting a proposal.

The separate agent's `PublicProposalDriver` also validates admission before
creating its private native proposal Workflow. It uses the existing generated
Flue agent/provider, fixed prompt/model, durable single-submission guard, original
lifetime ledger and four-call `friday-flue-proposal-v1` limit. Before inference it
rejects missing/reset/renamed budgets, missing historical reservations or exhausted
allowances. No notification text, project command or credential reaches the model.

Completed evidence binds the actual new Workflow output, immutable admission,
reservation/submission/agent UID/reply and an independent current ledger read.
Exactly one additional ten-cent reservation and every prior reservation are
required. Model text must match the bounded one-function correction grammar; it
is never executed as a command. Old model text/reservations cannot stand in for
a fresh proposal.

The App permanently claims a separate public writer slot before GitHub writes.
Repository/base/path/canonical patch/native verifier are fixed to the existing
selected private fixture. A bounded branch/run ID derives from the admitted
Issue, not a caller. The existing writer verifies the exact new commit with its
owned native Node check before proposing a PR. Writer and verifier tokens remain
separate, restricted and revoked finally. The model/source/receiver get neither.

The same acknowledged Slack card changes from preparation to verification to
the proposed-PR link, explicitly **not merged or deployed**. There are no approval,
merge or deployment calls. An ambiguous update cannot create a replacement root.
Failed verification cannot publish a PR success. Failures retain the same
operation/branch/model reservation without a paid retry. A proposed PR with an
uncertain final Slack update remains recorded in native history.

## Arming without an early error

The source has a separate durable arm record. Even after a later reviewed change
enables its public route, an unarmed `/failure` returns409 without consuming it.
Existing claims return410, never a cached500 replay.

Authenticated `PublicIncidentArmWorkflow` accepts only
`{mode:"arm-public-once"}`. The DO itself calls the App's private **read-only**
`PublicPipelineReadiness`, not its dispatcher/writer. No payload can supply a
matching-looking readiness receipt. The App checks the receiver enrollment for
the source's actual version, fixed policy/fixture and retained source mapping,
checks credential configuration, then asks the agent to validate the same current
ledger without inference. Only then is a version-pinned arm persisted. Version
drift holds; it is never reset or silently re-armed.

Arming is operator preparation, not a manual repair dispatch or public emission.
The incident begins only with a later ordinary GET and authentic Issue delivery.
Private source corroboration is not occurrence-API attestation: independent native
acceptance must read the actual Issue/occurrence and match all counterparts.

## Local checks and proof boundaries

```sh
node --test packages/github/src/public-*.test.ts
node --test test/apps/repair-agent/src/public-proposal-runtime.test.ts
node --test apps/effect-ci/src/public-incident-repair-runtime.test.ts
node --test test/apps/repair-events/src/public-activation-runtime.test.ts
node --test test/apps/repair-incident/src/*.test.ts
```

The generated-agent/real local Workflow test uses a fake SQLite AI broker seeded
with synthetic prior reservations: one new submission, reload/read recovery,
duplicate start without another spend, foreign admission rejection, and invalid
budget rejection before inference. No real ledger is seeded/refunded/reset.

The App workerd/SQLite/Workflow composition uses fake proposal/verifier/Slack
transports. It proves one card, a proposal only after verification, no proposal
after failed verification and permanent writer replay without model re-reads.
Existing shared writer tests separately use fake GitHub APIs and real local Node.
These are not one native HTTP500-to-PR run, real paid inference or live Slack proof.

## Reproducible native preparation

Use the installed `cf` CLI and owned configs, never personal OAuth in a Worker.
Discover commands anonymously, read help before mutations, and preserve existing
secrets/journals and the committed release. Build each app with `cf build` from its
directory. Every deployment still requires exact merged clean source, fresh
security/resource/idle-controller preflight, private create-only intent, one
deployment and independent readback. Never rerun old drivers blindly.

1. Bootstrap the receiver's private admission export with enrollment undefined.
   Its conditional config does not bind future source/dispatcher entrypoints yet.
2. Deploy agent proposal Workflow/driver and App dispatcher/writer/Workflow/readiness
   capabilities. Preserve existing exports, binding identities and secret names.
3. Prepare the final public source version with its durable arm guard. Independently
   read actual version/source. It must remain unarmed; `/failure` cannot consume it.
4. Pin receiver HOST enrollment to that actual source/version, fixed fixture bytes
   and owned Notifications policy. Its reviewed config enables only the fixed
   private source/dispatcher edges. Deploy and independently read back.
5. Re-read the real cumulative ledger, current approved provider price and all
   resources; retain a create-only intent before a genuine error/inference. Arm
   the final exact source once. Do not deploy another producer version afterward.
6. Load `/failure` once and observe authentic Issue/delivery/outbox, automatic native
   Workflows, fresh reservation, exact native Node check, proposed PR and same
   Slack card. Preserve failures; no manual repair dispatch or error reset/replay.

There is deliberately no command here to replay the existing error. Receiver/source
guides describe discovery/setup. Publish actual IDs/outcomes only after native
execution. The current native IDs and failed acknowledgement are recorded above.

## Resources, costs and safe stop

Receiver: existing notification secret/capture store, private source evidence and
isolated App dispatcher. Agent: receiver read-only admission, same AI broker and
generated agent storage. App: private admission/agent driver, one public writer
SQLite class, one repair Workflow and isolated dispatcher/readiness exports.
Source: native version metadata, one arming Workflow and read-only App readiness,
not paid dispatch/writer authority. No account/installation/target expansion,
new credential/provider or native Node container/image change is required.

Normal Worker/RPC/SQLite/Workflow/container metering applies. AI uses the existing
cumulative authorization, not a new pool per run/reset; reservations are not an
account-wide billing cap. Read actual remaining calls and approved provider price
before activation rather than inferring them from these docs.

Safe stop keeps/disables the source and HOST enrollment while preserving arm,
claim/capture/outbox/model/writer records. Never rename/delete a namespace to
retry, merge/deploy a repair proposal, remove unrelated resources or restore the
obsolete release baseline for rehearsal.
