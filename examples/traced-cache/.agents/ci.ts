import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

// Makes out/ and out/logs/, then writes out/greeting.txt from src/greeting.txt.
export const build = CI.step("build", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("node build.mjs")
})

// Bun reads src/greeting.ts through its module loader.
export const test = CI.step("test", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("bun test")
})

function* checks() {
  // On an Effect CI host, run in an image with Bun; a local run uses your machine's.
  yield* CI.image(new URL("./Dockerfile", import.meta.url))
  yield* build
  yield* test
}

export default CI.on({
  Push: checks,
  MergeQueue: checks,
})
