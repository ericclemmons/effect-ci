import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

import workflow from "../../ci.ts"
import * as actions from "../actions.ts"

const { plan } = await CI.runPromise(workflow, { mode: "plan", output: "silent" })

assert.deepEqual(
  plan.nodes.find((node) => node.id === "publish build")?.artifacts,
  [{ direction: "publish", name: "worker", paths: ["dist/worker.js"] }],
)
assert.deepEqual(
  plan.nodes.find((node) => node.id === "restore build")?.artifacts,
  [{ direction: "restore", name: "worker", paths: ["dist/worker.js"] }],
)

const commands: Array<string> = []
const executor: CI.CommandExecutor = {
  execute: ({ command }) => {
    commands.push(command)

    return Effect.succeed({ exitCode: 0, stderr: "", stdout: "" })
  },
}
await CI.runPromise(workflow, { executor, output: "silent" })

assert.deepEqual(commands, [
  "mkdir -p dist && echo worker > dist/worker.js",
  "test -f dist/worker.js",
])

// The restored build is a local workspace.
const restored = await CI.runPromise(CI.workflow("restore build", () => actions.deploy), { executor, output: "silent" })
assert.equal(restored.value.kind, "local")
