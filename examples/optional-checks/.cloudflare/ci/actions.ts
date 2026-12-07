import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

export const install = CI.action("install", () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec("npm ci", { cache: false })
})

export const lint = CI.check("lint", () => function* () {
  const workspace = yield* install()

  yield* workspace.exec("npm run lint")
})

export const format = CI.check("format", () => function* () {
  const workspace = yield* install()

  yield* workspace.exec("npm run format")
})
