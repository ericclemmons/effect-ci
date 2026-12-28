import * as CI from "effect-ci"

export const lint = CI.step("lint", function* () {
  return yield* (yield* CI.workspace).exec("pnpm run lint")
})

export const build = CI.step("build", function* () {
  return yield* (yield* CI.workspace).exec("pnpm run build")
})

export const test = CI.step("test", function* () {
  const packages = yield* build
  return yield* packages.exec("pnpm run test")
})

export default CI.on({ Push: () => CI.all([lint, test]), MergeQueue: () => CI.all([lint, test]) })
