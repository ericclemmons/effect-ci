import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

import workflow from "../../ci.ts"
import { authenticate } from "../actions.ts"

const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })

assert.deepEqual(planned.plan.nodes[0]?.secrets, ["GITHUB_TOKEN"])

const secret = "never-print-this-value"
const secrets = {
  resolve: (name: string) => Effect.succeed(Redacted.make(secret, { label: name })),
}
const executed = await CI.runPromise(workflow, { output: "silent", secrets })

assert.equal(executed.plan.nodes[0]?.status, "complete")
assert.doesNotMatch(JSON.stringify(executed), new RegExp(secret))

// `CI.on` returns no value, so the step runs in a plain workflow to show what it received.
const received = await CI.runPromise(CI.workflow("secure-secrets", () => authenticate), { output: "silent", secrets })

assert.equal(String(received.value), "<redacted>")
assert.doesNotMatch(JSON.stringify(received), new RegExp(secret))

const missing = CI.step<Redacted.Redacted<string>>("missing secret", function* () {
  return yield* Config.Redacted("EFFECT_CI_TEST_MISSING_SECRET")
})

await assert.rejects(
  CI.runPromise(CI.workflow("missing-secret", () => missing), { output: "silent" }),
  (error) => error instanceof CI.VariableError &&
    error.variable === "EFFECT_CI_TEST_MISSING_SECRET",
)
