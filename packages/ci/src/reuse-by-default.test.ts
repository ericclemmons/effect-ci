import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { writesNothing } from "./input-evidence-match.ts"

const traced = (task: string) => ({ trace: { tool: "vite-plus" as const, task } })

/** Runs `workflow` against a check cache that holds a pass for every request, and says
 * which steps asked it and which commands still ran. */
const run = async (workflow: CI.Workflow<unknown>) => {
  const asked: Array<string> = []
  const ran: Array<string> = []
  const result = await CI.runPromise(workflow, {
    output: "silent",
    executor: { execute: ({ command }) => Effect.sync(() => { ran.push(command); return { exitCode: 0, stdout: "", stderr: "" } }) },
    checkCache: {
      lookup: request => Effect.sync(() => { asked.push(request.stepId); return true }),
      record: () => Effect.void,
    },
  })
  return { asked: asked.sort(), ran: ran.sort(), result }
}

test("every step is reused by default, with no marker", async () => {
  const lint = CI.step("lint", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run lint", traced("lint"))
  })
  const build = CI.step("build", function* () {
    return yield* CI.Workspace.local("/fixture").exec("vp run build", traced("build"))
  })
  // A deploy is a step like any other: reused while its inputs are unchanged.
  const deploy = CI.step("deploy", function* () {
    yield* (yield* build).exec("vp run deploy", traced("deploy"))
  })
  const { asked, ran, result } = await run(CI.workflow("reuse", function* () {
    yield* lint
    yield* deploy
  }))
  assert.deepEqual(asked, ["build", "deploy", "lint"])
  assert.deepEqual(ran, [])
  assert.deepEqual(result.plan.nodes.map(node => [node.id, node.status]).sort(),
    [["build", "verified"], ["deploy", "verified"], ["lint", "verified"]])
})

test("CI.always is the only opt-out: it never asks and always runs", async () => {
  const smoke = CI.step("smoke", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run smoke", traced("smoke"))
  }).pipe(CI.always)
  const { asked, ran, result } = await run(CI.workflow("always", () => smoke))
  assert.deepEqual(asked, [])
  assert.deepEqual(ran, ["vp run smoke"])
  assert.equal(result.plan.nodes.find(node => node.id === "smoke")?.status, "complete")
})

test("a receipt skips only a pass that wrote nothing; one that wrote files is restored by Vite+", () => {
  const base = { root: ".", inputs: {}, env: {}, set: [] }
  assert.equal(writesNothing({ ...base, writes: [] }), true)
  assert.equal(writesNothing({ ...base, writes: ["dist/index.js"] }), false)
  // A receipt from before writes were recorded: unknown, so not skipped.
  assert.equal(writesNothing(base), false)
})
