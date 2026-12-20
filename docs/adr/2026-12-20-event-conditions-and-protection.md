# Event conditions, staged commits and branch protection in workflow code

Status: proposed (API-1). Prototype: branch `t3/workflow-event-conditions`.

Two questions from Eric:

1. Can `if (event…)` replace `CI.when(CI.Condition.ref("refs/heads/main"), deploy)`?
2. Should branch protection and the merge queue be described in code, maybe as a "staged" commit, and maybe with more than one workflow?

Short answers: **yes to 1, built and tested here**, and `ci plan` still prints the condition. **Yes to 2, but read the policy from the branch being protected, not from the commit asking to land.** It starts with a `Stage` event, which also fixes a live bug: today a queued commit that has not landed passes the "only on main" check.

---

## 1. `if (event…)` versus `CI.when`

### Options

| | A. `CI.when` (today) | B. Plain `if` (prototyped, **recommended**) | C. Yielded predicate |
|---|---|---|---|
| Code | `yield* CI.when(production, deploy)` | `if (CI.Event.$is("Push")(event) && event.branch === "main") yield* deploy` | `if (yield* CI.on.push("main")) yield* deploy` |
| Reads as | a combinator | JavaScript | JavaScript, with a yield |
| How `ci plan` sees both branches | plan mode always takes the branch and records the `Condition` | plans each representative event and merges the graphs (below) | the predicate returns `true` in plan mode |
| Run summary when skipped | `– deploy` (skipped) and `if:` | deploy is absent | deploy is absent |
| Sound? | yes: the condition is data | **observed**: a branch no representative event takes is missing from the plan | **no**: plan can't tell where the `if` block ends, so it can't scope the condition to the steps inside it |

C is out. It looks like B but can't attach the condition to the right steps, and its callback fix, `CI.when(CI.on.push("main"), function* () {…})`, is just A again.

### `ci plan` for each (real output from the prototype)

A ([`.agents/ci.ts`](../../examples/conditional-deploy/.agents/ci.ts "source")):

```text
CI plan: conditional-deploy
○ checkout
○ deploy depends on checkout
  if: event in [Push] and ref in [refs/heads/main]
  $ echo deploy
```

B ([`.agents/ci/if-event.ts`](../../examples/conditional-deploy/.agents/ci/if-event.ts "source")):

```ts
export default CI.workflow("conditional-deploy-event", function* ({ event }) {
  yield* test
  if (CI.Event.$is("Push")(event) && event.branch === "main") {
    yield* actions.deploy
  }
})
```

```text
CI plan: conditional-deploy-event
○ checkout
  if: event in [Push] and ref in [refs/heads/main]
○ test
  $ echo test
○ deploy depends on checkout after test
  if: event in [Push] and ref in [refs/heads/main]
  $ echo deploy
```

B is more accurate than A: `checkout` runs only for deploy, and only B shows that. Mermaid and DOT label deploy `(conditional)` in both.

### How B works

[`packages/ci/src/plan-events.ts`](../../packages/ci/src/plan-events.ts "source"), wired into `ci plan` in [`packages/cli/src/index.ts`](../../packages/cli/src/index.ts "source"):

1. `ci plan` runs the body once with the local event inside a `Proxy`. If the body never reads a deciding field (`_tag`, `ref`, `branch`, `base`, `number`, `action`, `name`, `raw`), that is the plan. Workflows that don't branch on the event behave exactly as before.
2. If it does read one, plan runs the body once per representative event: push to `main`, push to `feature`, a PR into `main`, and a manual run on `main`. A plan runs nothing, so this is cheap.
3. The plans are merged by step id. A step that only some events reach gets their condition, simplified to event kinds where possible, combined with any `CI.when` condition. The output is the same `Condition` data `CI.when` produces, so text, JSON, Mermaid and DOT need no changes.
4. `EFFECT_CI_EVENT` or `GITHUB_EVENT_NAME` pins one event: `ci plan` then plans that event only, as before.

Also new: `event.branch` (`"main"` for `refs/heads/main`), an additive field. **The landing page must write `event.branch === "main"`, not `event.ref === "main"`.** `ref` is the full `refs/heads/main`, so `event.ref === "main"` is always false and the deploy would silently never run.

### What B keeps and what it loses

- **Keeps:** the condition in `ci plan`, in every format. It keeps plain JavaScript, including `&&`, `||` and helper functions, and lets a branch run different steps (`if`/`else`), which `CI.when` can't express.
- **Loses:**
  - Proof. A branch taken only for events outside the representative set (tag pushes, `event.base === "release"`, schedules) is missing from the plan. The fix is the trigger declarations in §2: each one becomes a representative event.
  - The `– deploy (skipped)` line in the execution summary. Plan-merging for execution could add it back (step 3 above), but it doesn't yet.
- **Unchanged:** ordering still comes from what the body yields. The `if` adds no ordering of its own.

`CI.when` stays. It is the one to use when the condition must hold as data, for example when a host decides before planning. B is the default to teach.

---

## 2. Protection, the queue, and staged commits

### Today (facts, with sources)

- **What's protected:** only the default branch, always, with no setting to turn it off. Pushes to `main` are parked at `refs/effect-ci/candidates/<sha>`, must be fast-forwards, and are queued. Deleting `main` is refused. ([`apps/effect-ci/src/git-endpoint.ts:232-357`](../../apps/effect-ci/src/git-endpoint.ts "source"), [`artifacts-push.ts:188`](../../apps/effect-ci/src/artifacts-push.ts "source"))
- **Queue:** one Durable Object per repo and branch ([`merge-queue-object.ts:52`](../../apps/effect-ci/src/merge-queue-object.ts "source")). It stacks up to 8 candidates, each rebased onto the one ahead, and runs each one. It moves `main` by compare-and-swap when the front candidate passes ([`merge-queue.ts:152-210`](../../apps/effect-ci/src/merge-queue.ts "source")).
- **What runs:** one workflow (`.agents/ci.ts`), taken **from the candidate's own tree**. If it is missing, the package scripts run instead.
- **Event:** the candidate runs as `push` with `GITHUB_REF=refs/heads/main` ([`deploy-credentials.ts:73`](../../apps/effect-ci/src/deploy-credentials.ts "source"), [`merge-queue.ts:203`](../../apps/effect-ci/src/merge-queue.ts "source")).

Two consequences:

1. **Trust gap (today).** A commit decides which checks gate it. Push a commit that empties `.agents/ci.ts` and it lands once its own (empty) run passes. The host floor (fast-forward, queue, compare-and-swap, receipts) doesn't stop this.
2. **Speculative deploy (today).** A queued candidate looks like a push to `main`, so `CI.when(production, deploy)`, and B's `event.branch === "main"`, both deploy a commit that hasn't landed and may never land (it can fail or be dropped from the stack). This is the open "speculative deploy" item from #546.

### Is a queued commit a staged ref?

It already is one, under a different name: `refs/effect-ci/candidates/<sha>` is a commit that runs a workflow before `main` moves. Rename and expose it:

- Ref: `refs/staged/main/<n>`, where `n` is the queue position, so the stack is readable with `git ls-remote`.
- Event: a new `Stage` tag. `Event.Stage({ ref: "refs/staged/main/3", branch: "main", onto: <sha>, ... })`. `_tag` is `Stage`, not `Push`, so "only on main" conditions don't match an unlanded commit.
- After landing, the host starts an ordinary `Push` run for `main`. That run is where deploy belongs, and its checks replay from the stage run's receipts (same tree), so only deploy runs.

### Options

**A. Host-owned (today) plus `Stage`.** Same protection, nothing new to configure. One workflow branches on the event:

```ts
export default CI.workflow("ci", function* ({ event }) {
  yield* CI.all([lint, test])
  if (CI.Event.$is("Stage")(event)) yield* e2e                              // gates main
  if (CI.Event.$is("Push")(event) && event.branch === "main") yield* deploy  // after it lands
})
```

```text
○ lint
○ test
○ e2e after lint, test
  if: event in [Stage]
○ deploy after lint, test
  if: event in [Push] and ref in [refs/heads/main]
```

Trust: the gap stays (the candidate's tree still decides its checks). The speculative deploy is fixed.

**B. Workflows declare triggers, and the policy is read from the base (recommended).** Named workflows, each with `on`:

```ts
export const check = CI.workflow("check", { on: CI.on.push() }, function* () {
  yield* CI.all([lint, test])
})

// The only way main moves. Read from main's tree, not the candidate's.
export const stage = CI.workflow("stage", { on: CI.on.stage("main") }, function* () {
  yield* check
  yield* e2e
})

export const deploy = CI.workflow("deploy", { on: CI.on.push("main") }, function* () {
  yield* release
})
```

```text
$ ci list
check   on push (any branch)
stage   on stage main      gates refs/heads/main  (policy from main @ 1c3b682)
deploy  on push main
```

- The host routes each event to the workflows whose `on` matches, which replaces one-workflow-per-commit.
- Each `on` also becomes a representative event for §1's plan, closing the "observed, not proven" gap for declared triggers.
- Trust: the host loads **which workflow gates main** from `main`'s tree (the `before` commit), the same rule GitHub uses for rulesets and CODEOWNERS. A PR that weakens `stage` passes the current `stage`, and the weaker rule applies only after it lands.
  - It still runs its own `lint`/`test` code. The base fixes which workflow gates, not the bytes of every step.
  - Pinning step code to the base too would mean running the base's workflow against the candidate's tree. That is possible, but it breaks PRs that change their own build. Not proposed.
- The floor stays in the host: the default branch is always gated. Code can add gates (`on: CI.on.stage("release/*")`) but can't remove the default branch's.

**C. Full protection in code, including turning it off.** `CI.protect("main", { via: stage, required: [check] })`, `CI.protect("main", false)`.

- This changes a default: protection is currently always on.
- It also moves the floor into code. The first push of a repo has no base to read the policy from, so the host would need a bootstrap rule anyway.
- Listed for completeness. **Not recommended. Eric decides.**

### Recommendation

1. **Ship §1 B now** (this branch). Teach `if (CI.Event.$is("Push")(event) && event.branch === "main")`.
2. **Next, §2 A's `Stage` event.** It is small: the queue already has the ref and the run. It fixes the speculative deploy with no new config.
3. **Then §2 B:** `on` triggers, with the gating workflow read from `main`'s tree. This is the multi-workflow model and it closes the trust gap.
4. **C waits for Eric.** It changes the always-on default.

### Not done (and why)

- **`Stage` and `on` aren't built.** They touch the host Worker and the queue DO, and the brief said no host deploy. The sketches above are the API to approve first.
- **Skipped-branch lines in the run summary for B.** Not needed to prove the API.
- **A `CI.on.*` helper for `if` (`if (CI.on.push(event, "main"))`).** It saves little over `CI.Event.$is("Push")(event) && event.branch === "main"` and adds API surface.

### Alternatives considered

- **Changing `ref` to the short name.** A breaking change.
- **Running the full event matrix for every plan, even when the body never reads the event.** Rejected because it changes every existing plan's cost for nothing.
- **Parsing the body's source to find `event.*` comparisons.** Brittle, and it misses helper functions.
