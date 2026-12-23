# Event conditions, the merge queue and branch protection

Status: accepted (API-1, 2026-12-20).

- Event conditions (this PR, #663): `if (event.branch === "main") yield* deploy`.
- Merge-queue fix (#666): queued commits run as a `MergeQueue` event, and deploy waits until the commit lands.
- Protection: §3. CI-definition changes aren't gated: a known gap, by design.
- The gate's guarantees, model-checked (GATE-1): §4.

## 1. `if (event…)`

```ts
export default CI.on({
  Push: function* ({ branch }) {
    yield* test
    if (branch === "main") yield* actions.deploy
  },
  MergeQueue: () => test,
})
```

(Shown in today's `CI.on` form, EVENTS-1. API-1 shipped it as `CI.workflow("conditional-deploy-event", function* ({ event }) { … })`.)

[`examples/conditional-deploy/.agents/ci/if-event.ts`](../../examples/conditional-deploy/.agents/ci/if-event.ts "source")

- `event.branch` is new and additive: `"main"` for `refs/heads/main`, and absent for a pull request.
- `event.ref === "main"` is always false, because `ref` holds the full ref.
- `event.branch === "main"` is enough. Neither a pull request (`refs/pull/1/merge`) nor a queued commit (#666) has branch `main`.
- `_tag` is not needed. The docs build already rejects reading `_tag` directly in examples.

### The plan follows the event, like a run (what this PR ships)

Since 2026-12-23, told of no event, `ci plan` shows one plan per `CI.on` handler: [below](#every-event-under-its-own-heading-2026-12-23). Told of one, it does what this section says.

`ci plan` runs the body once with its event, the same as before this PR. A plain `if` shows the branch that event takes:

```text
$ EFFECT_CI_EVENT=push GITHUB_REF=refs/heads/main ci plan     $ EFFECT_CI_EVENT=pull_request ci plan
○ checkout                                                     ○ test
○ test                                                           $ echo test
  $ echo test
○ deploy depends on checkout after test
  $ echo deploy
```

What this loses compared with `CI.when`:

- There is no `if:` line, so one plan can't show both branches.
- There is no `– deploy (skipped)` line in the run summary.

`CI.when` stays for anyone who wants those. A plan's step can't be marked "conditional" without running the body for a second event: the step the body didn't take never reaches the plan.

### The multi-event plan we tried (commit `76e97b3`, removed)

- How it worked: `ci plan` passed the body an event wrapped in a `Proxy`. If the body read `branch`, `ref` or `_tag`, the plan ran it again for four sample events (push to main, push to a branch, PR, manual run). It merged the graphs and gave each step that only some events reached the condition those events share, printed as `if:`.
- Cost:
  - 104 lines in `plan-events.ts` and 20 in the CLI.
  - Two moving parts: the read-detecting Proxy and the graph merge.
  - Up to 5 plan passes.
- Limits:
  - The condition was observed, not proven. A branch only a tag push or schedule takes was missing.
  - The printed condition was rebuilt from the sample events, not taken from the `if`.
- **Recommendation: don't keep it.** Plans may not matter long-term. The `if` reads fine on its own. A one-line env preview (above) answers "what runs on main?" with zero new code.

### Every event under its own heading (2026-12-23)

Eric: "which plan is it going to show me?" Told of no event, `ci plan` answers for all of them:

```text
$ ci plan
▸ Merge queue
○ build
○ lint
▸ Push to main
○ build
○ deploy depends on build
▸ Push to another branch
  same as Merge queue
```

- It runs each `CI.on` handler for a fixed event, `Push` for main and for another branch. No Proxy, no merged graphs, and no condition worked out from an `if`: what was dropped above stays dropped.
- A step `CI.when` skips for an event isn't in that event's plan.
- Not shown: a branch only a tag or a certain branch name takes. Name the event to see it.
- An alert, a flag or a webhook gets a made-up body. A handler that needs a real one says so, and that is no failure.
- JSON has the same as `plans`. A graph (`mermaid`, `dot`) is still of one event. A host always names the event, so its plans are as before.

### Lint

- The official Effect lint rules are on: the `@effect/language-service` / Effect `tsgo` language server, with every diagnostic promoted to an error ([`tsconfig.json`](../../tsconfig.json), `pnpm lint`). This PR passes them.
- Effect has no official oxlint plugin. The ones that exist are third-party, for example [`@mpsuesser/oxlint-plugin-effect`](https://jsr.io/@mpsuesser/oxlint-plugin-effect) and [`effect-oxlint`/`tsgolint-effect`](https://www.pkgstats.com/pkg:effect-oxlint).
- Adopting one is a repo-wide choice with its own rule debt, so this PR doesn't take it on.
- The `_tag` smell is already caught: `apps/docs/scripts/api-reference.test.mjs` rejects it in examples.

## 2. The merge queue

### Today's bug

- A queued commit runs as `push` to `refs/heads/main`.
- It gets main's deploy credentials.
- So `if (event.branch === "main")` (or `CI.when(production)`) deploys a commit before it lands, including one that fails later in the queue or is dropped from the stack.

### Naming

| | GitHub | GitLab | Effect CI (#666) |
|---|---|---|---|
| Concept | merge queue | merge train | merge queue |
| Event | `merge_group` | pipeline with `CI_MERGE_REQUEST_EVENT_TYPE=merge_train` | `MergeQueue` (GitHub's `merge_group` maps to it) |
| Ref under test | `refs/heads/gh-readonly-queue/<base>/pr-<n>-<sha>` | `refs/merge-requests/<iid>/train` | `refs/effect-ci/queue/<base>/<sha>` |
| Branch it will land on | `merge_group.base_ref` | target branch | `event.base` (`"main"`) |

### The fix

- **Queue runs:** a queued commit runs as `MergeQueue`, with `ref` set to its queue ref and `base` set to `main`. Its `event.branch` is not `main`, and it gets no deploy credentials.
- **After landing:** once the host moves main, it starts a `Push` run for `main` at that commit. Checks replay from the queue run's receipts, so only steps without receipts run, such as deploy.

## 3. Protection: who decides what gates `main`?

### The scenario (today)

1. An agent is told to make CI green. `lint` fails on its branch.
2. It deletes `lint` from `.agents/ci.ts` and pushes to `main`.
3. The queue runs the candidate's own `.agents/ci.ts`, which has no `lint`. The run passes and the commit lands.
4. `main` now has a lint error and no lint check, and every later push inherits that.

Nobody approved the removal. The host checked only "did the commit's own CI pass?".

### PRs must still be able to fix their own CI

Reading the gate from `main`'s tree instead would break this.

- Example: a PR fixes a check whose command is wrong in `main`'s copy. It runs `main`'s broken check and can never land.
- So the candidate's own CI must keep running. That is how a PR iterates on and fixes CI, on its branch and in the queue.

### Decision: a known gap, by design

- Effect CI is high-trust for agents. The host owns protection, the queue and deploy credentials. It doesn't judge what a commit's CI checks.
- So a commit's own CI can weaken the checks that gate it, as in the scenario above. That is accepted.
- Gating CI changes is process, not a goal of this project, and we won't reinvent it. #667 prototyped an approval gate and was closed.

## 4. The gate's guarantees (GATE-1)

Protected main and the queue are always on, never opt-in: [the opt-in options, rejected](2026-12-21-gate-opt-in-rejected.md). No compatibility paths: an approval request without its key is never asked.

A TLA-ts check (VERIFY-1) found four ways around §2. GATE-1 closes them. Models: `apps/effect-ci/models` (`zsh check.sh`).

### The laws

| Law | Model invariant |
|---|---|
| Main is only at a commit that passed, except while a raw push's own event is still in flight | `mainOnlyAtPassedCommits` |
| Only a passing **MergeQueue run** of the commit lands it | `landsOnlyMergeQueueRuns` |
| The deploy token and a queue run's receipts go only to a commit the host **landed** | `noCredentialBeforeLanding` |
| A schedule runs only a head the host landed | `noScheduledCredentialBeforeLanding` |
| A host approval runs the request the approver saw | `hostApprovesWhatWasShown` |

`check.sh` also puts each hole back (a mutant) and expects its invariant to break.

### One record: `landed`

- The host records `landed(repo, branch, commit)` when its compare-and-swap moves the branch to a commit whose MergeQueue run passed.
- `landed` alone decides trust:
  - the deploy token (`runEnvironment`)
  - trust in the commit's queue receipts (`reuseNamespacesOf`)
  - the installed snapshot
  - schedule runs
  - `POST /runs` as `refs/heads/main` (403 otherwise)
- Any other run as `refs/heads/main` still runs, with no token, and only reads.
- Other `EFFECT_CI_DEPLOY_REFS` refs never deploy: the host lands only the default branch.

### The fixes

| Hole | Was | Now |
|---|---|---|
| **F1** raw push, take-back refused | ran as main, with the token | parked, a MergeQueue run, lands when it passes (on its base, or as a fast-forward of the branch) |
| **F1** a take-back's target | `before`, even an unchecked raw push | the last commit before any raw push the host still holds (`trustedBase`) |
| **F1** "the host's own move" | one slot per branch, by target commit | one record per move, `before → after`, taken by its own event; it starts nothing |
| **F2** queue / pending merge / raw-push pass-through | any passing run of the commit | its own MergeQueue run (`queueRunId`). Per-check reuse from receipts still applies (#672) |
| **F3** schedule | main's head, whatever it is | only a landed head |
| **F4** host approval | `EFFECT_CI_APPROVAL_<STEP>=true` | also `EFFECT_CI_APPROVED_REQUEST_<STEP>=<key>`. A rerun with another request is reported and asked again |

### Known limits

- A raw push of a commit whose MergeQueue run passed stays, and the host lands it as its own (a rollback to a landed commit too).
- Model bounds: 3 commits in a chain, the queue's front entry, ≤ 6 events in flight. No rebase conflicts, no liveness.

## 5. Events that are not pushes (EVENTS-1)

Status: accepted (Eric, 2026-12-21). Options and trade-offs are in EVENTS-1's proposal. Eric chose A.

```ts
export default CI.on({
  Push: function* ({ branch }) { yield* checks; if (branch === "main") yield* deploy },
  MergeQueue: () => checks,
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : CI.ignore,
})
```

- Every workflow is `CI.on({ … })`, keyed by event tag, catchTags-style, with no name.
  - A missing key means no run. On the host, `POST /events/<repo>` answers a silent `202 ignored`, with no run page entry.
- Custom events use the generic `Webhook`; the handler decodes `body` with Schema.
- A plain local `effect-ci run` is a `Push` of the local branch.

### Trust model

| | Push to main (landed) | MergeQueue | Event (`POST /events`) |
|---|---|---|---|
| Code that runs | the landed commit | the candidate's own | **the landed default-branch head**, re-checked before the token is minted |
| `ref` | `refs/heads/main` | queue ref | none |
| Deploy token | when a step declares `CLOUDFLARE_API_TOKEN` | never | **when a step declares `CLOUDFLARE_API_TOKEN`** (Eric: "ci.ts declares it") |
| Other secrets | declared per step (#741) | declared per step | declared per step |
| Writes receipts / task cache / snapshot | its own run's cache, snapshot | receipts for its commit, its own run's cache | **no**: payload-shaped steps never seed a skip |
| Step replay key | tree | tree | tree **+ event payload** (each delivery runs once; a retry replays) |

- Only landed code handles events, as with schedules. A branch can't add a handler that sees payloads, secrets or the deploy token.
- Events are authenticated by signature: an HMAC with `EFFECT_CI_EVENTS_SECRET`, within 5 minutes. `/events` bypasses Access.
- Known gap: whoever holds the events secret chooses the payload, so they can trigger a landed handler, including one that deploys. That's the same power as the handler's author intended.
