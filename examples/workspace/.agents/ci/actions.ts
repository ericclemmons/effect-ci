import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

export const checkout = CI.step("workspace checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout({ directory: "app" })
})

export const inspect = CI.step("inspect files", function* () {
  const workspace = yield* checkout
  if (!(yield* workspace.exists("input.txt"))) {
    return yield* Effect.fail(new Error("input.txt is required"))
  }
  const contents = yield* workspace.readFile("input.txt")
  if (contents !== "original\n") {
    return yield* Effect.fail(new Error("Unexpected source contents"))
  }
}).pipe(CI.check)

export const restore = CI.step("restore checkpoint", function* () {
  const workspace = yield* checkout
  const saved = yield* workspace.checkpoint("before-edit")
  yield* workspace.exec("printf changed > input.txt")
  const restored = yield* saved.restore()
  if ((yield* restored.readFile("input.txt")) !== "original\n") {
    return yield* Effect.fail(new Error("Checkpoint did not restore the original file"))
  }
  return restored
})

export const compare = CI.step<CI.SourceChanges>("source comparison", function* () {
  const source = yield* CI.Source
  return yield* source.changes()
})
