import assert from "node:assert/strict"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { workspaceFanout } from "./workspace-fanout.ts"

const plan = async <A>(workflow: CI.Workflow<A>) => (await Effect.runPromise(CI.run(workflow, {
  mode: "plan", output: "silent",
  source: { checkout: Effect.succeed(CI.Workspace.local("/plan")) },
}))).plan

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})
const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("pnpm install")
})
const check = (name: string) => CI.step(name, function* () {
  const workspace = yield* install
  return yield* workspace.exec(`pnpm run ${name}`)
}).pipe(CI.check)

test("a linear chain snapshots nothing: each action continues in the live workspace", async () => {
  const workflow = CI.workflow("chain", function* () {
    yield* check("test")
  })
  assert.deepEqual(workspaceFanout(await plan(workflow)), [])
})

test("a workspace several actions consume is snapshotted, even when they only read it", async () => {
  const workflow = CI.workflow("checks", function* () {
    yield* check("lint")
    yield* check("test")
  })
  assert.deepEqual(workspaceFanout(await plan(workflow)), ["install"])
})
