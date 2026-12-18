import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Tools from "@effect-ci/source-tools"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const format = CI.step("format source", function* () {
  const workspace = yield* checkout
  const path = "app/src/index.ts"
  const source = yield* workspace.readFile(path)

  if (source === undefined) {
    return yield* Effect.fail(new ActionsError(`Missing ${path}`))
  }

  const formatted = yield* Tools.format({ files: { [path]: source }, options: { semi: false } })

  if (formatted.files[path] !== source) {
    return yield* Effect.fail(new ActionsError(`${path} is not formatted`))
  }
}).pipe(CI.check)
