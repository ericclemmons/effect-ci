import * as CI from "@effect-ci/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

// Makes out/ and out/logs/, then writes out/greeting.txt from src/greeting.txt.
export const build = CI.action("build", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("node build.mjs")
})

// Bun reads src/greeting.ts through its module loader.
export const test = CI.action("test", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("bun test")
})

export default CI.workflow("traced-cache", function* () {
  // On an Effect CI host, run in an image with Bun; a local run uses your machine's.
  yield* CI.image(new URL("./Dockerfile", import.meta.url))
  yield* build()
  yield* test()
})
