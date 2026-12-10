import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"

import workflow from "../workflow.ts"

const { plan } = await CI.runPromise(workflow, {
  mode: "plan",
  output: "silent",
})

assert.deepEqual(CIInternal.planRerun(plan, ["test"]), {
  requested: ["test"],
  rerun: ["test", "build"],
  reuse: ["checkout", "install", "format", "lint"],
})

assert.deepEqual(CIInternal.planRerun(plan, ["install"]), {
  requested: ["install"],
  rerun: ["install", "test", "build", "format", "lint"],
  reuse: ["checkout"],
})

assert.deepEqual(CIInternal.planRerun(plan, ["format"]), {
  requested: ["format"],
  rerun: ["format"],
  reuse: ["checkout", "install", "test", "build", "lint"],
})

assert.throws(
  () => CIInternal.planRerun(plan, ["missing"]),
  (error) => error instanceof CIInternal.WorkflowPlanError &&
    error.message === "Unknown workflow node: missing",
)
