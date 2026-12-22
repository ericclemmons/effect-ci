import assert from "node:assert/strict"
import test from "node:test"
import * as Data from "effect/Data"
import * as CI from "./index.ts"

test("async workflow bodies retain tagged failures and command diagnostics", async () => {
  class PublishError extends Data.TaggedError("PublishError")<{ message: string }> {}
  for (const error of [
    new CI.CommandError({ stepId: "compile", command: "tsc", cwd: "/workspace", exitCode: 2, details: "missing export", output: {
      stdout: "compiler context", stderr: "missing export", truncated: false,
    } }),
    new PublishError({ message: "publication refused" }),
  ]) {
    await assert.rejects(CI.runPromise(CI.workflow("promise errors", async () => { throw error }), { output: "silent" }),
      observed => observed === error)
  }
})

test("untyped promise rejections retain their cause and message in a typed failure", async () => {
  const cause = new Error("transport failed")
  await assert.rejects(CI.runPromise(CI.workflow("promise errors", async () => { throw cause }), { output: "silent" }), error => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, cause.message)
    assert.equal(error.cause, cause)
    assert.equal((error as Error & { _tag: string })._tag, "WorkflowOperationError")
    return true
  })
})
