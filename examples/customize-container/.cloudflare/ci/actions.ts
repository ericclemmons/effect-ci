import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout
})

export const bunVersion = CI.action("bun version", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("bun --version")
})

export const runWithBun = CI.action("run with bun", () => function* () {
  const workspace = yield* bunVersion()

  return yield* workspace.exec("bun hello.ts")
})
