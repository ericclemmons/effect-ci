import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"

import workflow, { production } from "../../ci.ts"
import ifElse from "../if-else.ts"
import ifEvent from "../if-event.ts"

for (const name of ["pull_request", "push", "release"] as const) {
  for (const ref of ["refs/heads/main", "refs/heads/feature", "refs/tags/v1"] as const) {
    assert.equal(
      CIInternal.matchesCondition(production, CIInternal.eventFromName(name, { provider: "github", ref })),
      name === "push" && ref === "refs/heads/main",
    )
  }
}

const planned = await CI.runPromise(workflow, {
  event: CI.Event.PullRequest({ ref: "refs/pull/1/merge", raw: { provider: "github" } }),
  mode: "plan",
  output: "silent",
})

assert.deepEqual(planned.plan.nodes.find((node) => node.id === "deploy")?.condition, production)
assert.match(CIInternal.formatPlan(planned.plan), /if: event in \[Push\] and ref in \[refs\/heads\/main\]/)

let executions = 0
const executor: CI.CommandExecutor = {
  execute: () => {
    executions++

    return Effect.succeed({ exitCode: 0, stderr: "", stdout: "" })
  },
}

const skipped = await CI.runPromise(workflow, {
  event: CI.Event.PullRequest({ ref: "refs/pull/1/merge", raw: { provider: "github" } }),
  executor,
  output: "silent",
})

assert.equal(executions, 0)
assert.equal(skipped.plan.nodes.find((node) => node.id === "deploy")?.status, "skipped")

await CI.runPromise(workflow, {
  event: CI.Event.Push({ ref: "refs/heads/main", raw: { provider: "github" } }),
  executor,
  output: "silent",
})

assert.equal(executions, 1)

// Source providers expose a complete comparison; ordinary if/else chooses the
// branch. These provider-boundary cases are not native hosted diff evidence.
for (const [paths, shouldDeploy] of [
  [["examples/conditional-deploy/index.html"], true],
  [["packages/ci/src/index.ts"], true],
  [["README.md"], false],
  [[], false],
] as const) {
  executions = 0
  const result = await CI.runPromise(ifElse, { executor, output: "silent", source: {
    changes: () => Effect.succeed({ status: "known", base: "a".repeat(40), head: "b".repeat(40), paths }),
    checkout: Effect.suspend(() => shouldDeploy
      ? Effect.succeed(CI.Workspace.local("/fixture"))
      : Effect.die("An unchanged project must not checkout")),
  } })
  assert.equal(executions, shouldDeploy ? 1 : 0)
  assert.equal(result.plan.nodes.some(node => node.id === "deploy"), shouldDeploy)
}

// A plain `if (event...)` keeps its condition in the plan: plan each
// representative event, as `ci plan` does, and merge.
{
  const base = CIInternal.eventFromName("workflow_dispatch", { provider: "local", ref: "refs/heads/feature" })
  const watched = CIInternal.watchEvent(base)
  await CI.runPromise(ifEvent, { event: watched.event, mode: "plan", output: "silent" })
  assert.equal(watched.read(), true)
  const runs = []
  for (const event of CIInternal.representativeEvents(base)) {
    runs.push({ event, plan: (await CI.runPromise(ifEvent, { event, mode: "plan", output: "silent" })).plan })
  }
  const merged = CIInternal.mergeEventPlans(runs)
  assert.equal(merged.nodes.find(node => node.id === "test")?.condition, undefined)
  assert.deepEqual(merged.nodes.find(node => node.id === "deploy")?.condition, production)
  assert.match(CIInternal.formatPlan(merged), /deploy depends on checkout after test\n  if: event in \[Push\] and ref in \[refs\/heads\/main\]/)

  // A body that never reads the event plans once, as before.
  const untouched = CIInternal.watchEvent(base)
  await CI.runPromise(ifElse, { event: untouched.event, mode: "plan", output: "silent" })
  assert.equal(untouched.read(), false)

  // Executing runs only the branch the real event takes.
  for (const [name, ref, deploys] of [
    ["push", "refs/heads/main", true],
    ["push", "refs/heads/feature", false],
    ["pull_request", "refs/pull/1/merge", false],
  ] as const) {
    executions = 0
    const result = await CI.runPromise(ifEvent, {
      event: CIInternal.eventFromName(name, { provider: "github", ref }),
      executor,
      output: "silent",
      source: { checkout: Effect.succeed(CI.Workspace.local("/fixture")) },
    })
    assert.equal(executions, deploys ? 2 : 1)
    assert.equal(result.plan.nodes.some(node => node.id === "deploy"), deploys)
  }
}
