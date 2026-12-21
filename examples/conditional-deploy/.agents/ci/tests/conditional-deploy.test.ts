import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"

import workflow, { production } from "../../ci.ts"
import ifApproval from "../if-approval.ts"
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

// A commit waiting in a merge queue has not landed: no production deploy, on GitHub
// (merge_group, gh-readonly-queue ref) or on the host (merge_queue ref).
for (const [ref, payload] of [
  ["refs/heads/gh-readonly-queue/main/pr-1-abc", { merge_group: { base_ref: "refs/heads/main", head_ref: "refs/heads/gh-readonly-queue/main/pr-1-abc" } }],
  ["refs/effect-ci/queue/main/abc", { merge_group: { base_ref: "refs/heads/main" } }],
] as const) {
  const queued = CIInternal.eventFromName("merge_group", { provider: "github", ref, payload })
  assert.equal(queued._tag, "MergeQueue")
  assert.equal(CI.Event.$is("MergeQueue")(queued) && queued.base, "main")
  assert.equal(CIInternal.matchesCondition(production, queued), false)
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

// A plain `if (event.branch === "main")`: a plan or a run takes the branch its event takes.
for (const [name, ref, deploys, commands] of [
  ["push", "refs/heads/main", true, 2],
  // The example handles Push and MergeQueue only: a manual run or a pull request runs nothing.
  ["workflow_dispatch", "refs/heads/main", false, 0],
  ["push", "refs/heads/feature", false, 1],
  ["pull_request", "refs/pull/1/merge", false, 0],
] as const) {
  const event = CIInternal.eventFromName(name, { provider: "github", ref })
  const planned = await CI.runPromise(ifEvent, { event, mode: "plan", output: "silent" })
  assert.equal(planned.plan.nodes.some(node => node.id === "deploy"), deploys)

  executions = 0
  const result = await CI.runPromise(ifEvent, {
    event,
    executor,
    output: "silent",
    source: { checkout: Effect.succeed(CI.Workspace.local("/fixture")) },
  })
  assert.equal(executions, commands)
  assert.equal(result.plan.nodes.some(node => node.id === "deploy"), deploys)
}

// An approval and a command in the workflow body, only on main: the command waits for the answer.
for (const [ref, decision] of [
  ["refs/heads/main", "approved"],
  ["refs/heads/main", "rejected"],
  ["refs/heads/feature", "approved"],
] as const) {
  const event = CIInternal.eventFromName("push", { provider: "github", ref })
  const onMain = ref === "refs/heads/main"
  const planned = await CI.runPromise(ifApproval, { event, mode: "plan", output: "silent" })
  assert.equal(CIInternal.formatPlan(planned.plan).includes("⏸ Ship it? after build, lint\n○ echo deploy if approved\n  $ echo deploy"), onMain)

  const log: Array<string> = []
  const run = CI.runPromise(ifApproval, {
    event,
    output: "silent",
    source: { checkout: Effect.succeed(CI.Workspace.local("/fixture")) },
    executor: { execute: ({ command }) => Effect.sync(() => {
      log.push(command)
      return { exitCode: 0, stderr: "", stdout: "" }
    }) },
    approval: { request: (request) => Effect.sync(() => {
      log.push(request.title)
      return { decision, actor: "eric" }
    }) },
  })
  if (decision === "rejected") await assert.rejects(run, /rejected/)
  else await run
  assert.deepEqual(log.slice(2), onMain ? decision === "approved" ? ["Ship it?", "echo deploy"] : ["Ship it?"] : [])
}
