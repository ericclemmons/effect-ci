> **Status: rejected (2026-12-21).** Protected main and the merge queue stay always on: the host does the right thing by default. Nothing here was built. Kept as prior art for [the ADR](2026-12-20-event-conditions-and-protection.md#4-the-gates-guarantees-gate-1).

# Protected main: forced by the host, or opt-in from the workflow?

GATE-1 follow-up. A proposal only; nothing is built. Eric decides.

## First: branches can already fail

That's how it works today (`git-endpoint.ts:232-267`):

| Push to | What the host does | Can it fail? |
|---|---|---|
| `feature/*`, any other branch | Moves the ref **at once**, then starts a `Push` run and streams the result | ✅ Yes. Red is reported, never blocked |
| the default branch (`main`) | Parks the commit, queues it, lands it **only if its MergeQueue run passes** | ❌ The push is rejected (`! [remote rejected]`) |

So the only open question is whether the **`main` gate** should be forced for every repository by the host, or switched on by the repository.

## What must not break

The gate is also a **security boundary**. The deploy token and main's receipt namespace trust only commits the host landed (`landed`, GATE-1).

So the switch:

- must be read from a tree the host already trusts (main's last landed commit), never from the candidate's own `ci.ts`;
- needs a clear answer for who gets the deploy token when the gate is off.

---

## Option A: host default-on, with an operator opt-out (today plus a flag)

```ts
// .agents/ci.ts: nothing changes. Protection isn't in workflow code.
export const deploy = CI.step("deploy", function* () {
  yield* CI.when(CI.Condition.event("Push").ref("refs/heads/main"))
  // …
})
```
```sh
# Operator, per host or per repository (new):
EFFECT_CI_PROTECTED_BRANCHES="main"      # default
EFFECT_CI_PROTECTED_BRANCHES=""          # off: main is a plain branch
```

**The host enforces:**
- protected branches: queue, CAS landing, `landed`;
- other branches: move at once.
- With the gate off, every push to main counts as landed: its run gets the token, as on GitHub without branch protection.

| | Under A |
|---|---|
| `landed` | Protected: set only by the CAS landing after a MergeQueue pass. Off: set for every push to main |
| F1 / F2 | Hold on protected branches. With the gate off they don't apply: no take-back, no queue |
| F3 | Holds. Off: a schedule runs any head, and every head is landed by definition |
| F4 | Unchanged (it's about approvals, not the gate) |
| POST /runs | Holds |
| TLA-ts | No change. Add `protected: boolean` to `gate.tla.ts` and turn each invariant into `protected ⇒ …` |

- ➕ Safest. Nothing in a repository can weaken it.
- ➖ The switch lives outside the repo, not in ci.ts. Eric's "pipe it in" intent is missed.

## Option B (recommended): declared in `ci.ts`, read from main's landed tree

```ts
// .agents/ci.ts
export const validate = CI.all([check, test, build])

// New: the host reads this export as text, like `export const schedule`.
// It never imports the module.
export const protect = ["main"]            // queue + gate main; omit it for a plain remote
```

```sh
git push cloudflare feature/x   # moves at once, red or green
git push cloudflare main        # with `protect`: queued, lands only if green
                                # without it: moves at once, like any branch
```

**The host enforces:**
- On each push to a branch, it reads `protect` from **the branch's current landed head**, not from the pushed commit. This is the same text-only parse as `repository-schedule.ts` `scheduleExport`.
- A listed branch gets today's gate and every GATE-1 law.
- An unlisted branch is a plain branch. Every head counts as landed, so main's run deploys.
- Adding or removing `protect` is itself a commit:
  - **Removing** it goes through the gate the last time. Because it's read from main's tree, the candidate can't skip its own gate.
  - **Adding** it takes effect from the next push after it lands.
- Defaults:
  - New repositories: **opt-in**, which is Eric's intent. `effect-ci init` writes `export const protect = ["main"]` into the template, so the default you see is protected and the default by omission is plain.
  - Existing repositories with a host-landed main: keep protection until their `ci.ts` says otherwise, so this ships without a silent downgrade.

| | Under B |
|---|---|
| `landed` | Protected (per main's landed tree): set only by the CAS landing. Unprotected: set for every push |
| F1 / F2 | Hold whenever main's landed tree lists the branch. A raw push to an unprotected main isn't taken back: there's nothing to gate |
| F3 | Protected: only a landed head. Unprotected: any head (all are landed) |
| F4 | Unchanged |
| POST /runs | Protected: only a landed commit. Unprotected: any main commit, which is what "plain branch" means |
| TLA-ts | Add `protect: boolean`, read from the landed tree, and the action `toggleProtect` as a landing. Invariants become `protectedAtLanding(main) ⇒ …`. New invariant `noSelfUnprotect`: a candidate's own `protect` never decides its own gate (a mutant reads the candidate's tree and must fail) |

- ➕ Lives in the repo, so you see it, review it and diff it.
- ➕ Opt-in.
- ➕ Can't be skipped by the commit that changes it.
- ➕ Reuses the schedule-export pattern.
- ➖ One more literal export to document.
- ➖ The ADR §3 "known gap" grows: a landed commit can turn protection off for later pushes. It's still high-trust, and it's audit-visible.

## Option C: a step or layer in the workflow (`CI.mergeQueue`)

```ts
// .agents/ci.ts
export default CI.on({
  Push: () => validate,
  MergeQueue: () => validate,
}).pipe(CI.protect({ branch: "main", requires: validate }))   // a Layer the run provides
```

**The host enforces:** whatever the **candidate's own run** reports, from inside its container.

| | Under C |
|---|---|
| `landed` | Set when the candidate's own run says it passed its gate: a self-report |
| F1 / F2 | **Lost.** The run that decides "gate me" is the candidate's own code. It can drop `CI.protect` and land red, and its main run then deploys |
| F3 / POST /runs | **Lost** with F1 |
| F4 | Unchanged |
| TLA-ts | `noCredentialBeforeLanding` no longer holds in any meaningful sense. "Landed" means "the candidate said so" |

- ➕ The most "pipe-able". It composes like any other Effect layer.
- ➖ It turns the gate from a host guarantee into the candidate's self-report. Branch receipts and the deploy token go with it. Only workable if the host also refuses deploy tokens to unprotected landings, which turns it back into B.

---

## Recommendation: **B**

It meets Eric's intent:
- failing branches are fine (they already are);
- protecting main is something the repo opts into, in `ci.ts`.

It keeps every GATE-1 law for repos that opt in, because the switch is read from main's landed tree, never from the candidate's.

**Cost:**
- a text-parsed `protect` export (about 30 lines, the schedule pattern);
- `git-endpoint.ts` and `gateRawPush` check it instead of `defaultBranch`;
- `landed` is set on every push to an unprotected branch;
- the `gate.tla.ts` extension and the `noSelfUnprotect` mutant;
- an ADR §5.

**Not taken:**
- A: safe, but not in the workflow.
- C: makes the gate a self-report and loses F1–F3.

## For Eric

1. **Existing repos:** keep protection until their `ci.ts` opts out (recommended), or drop it on deploy?
2. **Unprotected main:** should it still get the deploy token on every push (GitHub-like, recommended), or no token at all without protection?
3. **Other branches:** may `protect` list branches besides the default (for example `release/*`)? The queue already works per branch, so it's cheap.
