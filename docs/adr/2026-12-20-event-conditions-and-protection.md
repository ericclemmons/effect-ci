# Event conditions, the merge queue and branch protection

Status: accepted (API-1, 2026-12-20). The full CI security model is to be revisited (§4).

- Event conditions (#663, merged): `if (event.branch === "main") yield* deploy`.
- Merge-queue fix (#666, merged): queued commits run as a `MergeQueue` event, and deploy waits until the commit lands.
- Protection (#667): §3, option C. Approve changes to CI; don't read CI from `main`.

## 1. `if (event…)`

```ts
export default CI.workflow("conditional-deploy-event", function* ({ event }) {
  yield* test
  if (event.branch === "main") yield* actions.deploy
})
```

[`examples/conditional-deploy/.agents/ci/if-event.ts`](../../examples/conditional-deploy/.agents/ci/if-event.ts "source")

- `event.branch` is new and additive: `"main"` for `refs/heads/main`, and absent for a pull request.
- `event.ref === "main"` is always false, because `ref` holds the full ref.
- `event.branch === "main"` is enough. Neither a pull request (`refs/pull/1/merge`) nor a queued commit (#666) has branch `main`.
- `_tag` is not needed. The docs build already rejects reading `_tag` directly in examples.

### The plan follows the event, like a run (what this PR ships)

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

Reading the gate from `main`'s tree (option B in the first draft) breaks this.

- Example: a PR fixes a check whose command is wrong in `main`'s copy. It runs `main`'s broken check and can never land.
- So the candidate's own CI must keep running. That is how a PR iterates on and fixes CI, on its branch and in the queue.

### Options

| | Who decides | A PR can fix CI | The agent scenario |
|---|---|---|---|
| **A. Host-owned + MergeQueue (today plus #666)** | the candidate | yes | lands silently |
| **B. Gate read from main's tree** | `main` | **no**: deadlocks on its own fix | blocked |
| **C. A + approval for changes to CI (recommended)** | the candidate, and a person for changes to CI | yes | waits for a person |

**C, concretely:**

1. A queued commit whose diff from `main` touches the CI definition (`.agents/**`, or `package.json` scripts when CI is inferred) gets a host gate before it can land.
2. The host plans `main`'s CI and the candidate's CI for the `MergeQueue` event, and puts the difference in the approval request, for example `removed check: lint`.
3. The existing approvals carry it: the push prompt and the phone link.

Trust limits of C:

- The approver must not be the pusher. An agent holding `EFFECT_CI_APPROVAL_*` could approve itself, so the answer must come through a link that goes to a human.
- The plan diff is advice. The gate is "CI changed", because a plan can't see a check whose command changed inside a step body.

Not recommended: `CI.protect("main", false)`, which turns protection off in code. It changes the always-on default, and Eric decides that.

**Decision: C**, built in #667 on the approvals machinery from #531. It keeps "host-owned + MergeQueue", keeps CI fixable in a PR, and turns the silent removal into a question for a person.

## 4. Security model (for now)

**The trust boundary, in plain words:**

- **CI is code in the commit.** Every branch, PR and queued commit runs its own `.agents/ci.ts`. A PR iterates on CI the same way it iterates on anything else, and what it tests is the PR's CI, not the host's.
- **Landing on `main` is the only gate.** Someone chooses to merge. A commit that changes the CI definition (the project's `.agents/**`, or `package.json` when CI runs the package scripts) lands only after a person who didn't push it approves. The approval shows the plan diff, such as `removed check: lint`.
- **What this stops:** one actor, whether a person or an agent, emptying out CI and landing that alone.
- **What the host owns, and code can't change:**
  - the protected default branch;
  - fast-forward only;
  - the merge queue and its compare-and-swap;
  - receipt signing;
  - deploy credentials, which only runs on `main` get, after landing.

**What it doesn't cover yet:**

- **Two colluding identities.** A second account can approve. The rule is "not the pusher", not "an owner".
- **Code CI imports from outside `.agents/`.** CI that runs a script in `scripts/` or a package's own `test` script can be weakened without touching the CI definition, for example `"test": "exit 0"` in an authored-CI project.
- **Pushes made straight to Artifacts with an account token.** They have no known pusher, so any signed-in approver counts.
- **Approvals with no Access identity.** Token links from Slack or the phone can't prove who answered, so they don't count for this gate.

**Open questions for the security-model conversation:**

1. Should the approver be an owner or a listed reviewer (a CODEOWNERS-like list in host config), rather than "anyone but the pusher"?
2. Should the gate follow what CI reads, using the traced inputs of the base's checks, instead of a fixed path list? That would catch `scripts/**` and test scripts.
3. Should a change that only *adds* checks skip the approval?
4. How should an agent's identity be modeled: its own service token, or acting for the person who launched it? Who can approve an agent's push?
5. Should protection be configurable per branch (`release/*`), and where: host config or code read from `main`?
6. Who may turn protection off, if anyone? Today no one can.
7. Should landing require receipts for the base's checks (each check `main` ran passed on the candidate), on top of "its own run passed"?
