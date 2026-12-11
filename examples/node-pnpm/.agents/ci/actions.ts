import * as CI from "@effect-ci/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout
})

export const install = CI.action("install", () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec("pnpm install --ignore-workspace --frozen-lockfile", { cache: false })
})

export const lint = CI.action("lint", () => function* () {
  const workspace = yield* install()
  return yield* workspace.exec("pnpm lint")
})

export const format = CI.action("format", () => function* () {
  const workspace = yield* install()
  return yield* workspace.exec("pnpm format")
})

export const test = CI.action("test", function* () {
  const workspace = yield* install()
  yield* CI.all([lint(), CI.optional(format())], { concurrency: "unbounded" })
  return () => workspace.exec("pnpm test")
})

export const build = CI.action("build", function* () {
  const workspace = yield* test()
  return () => workspace.exec("pnpm build")
})
