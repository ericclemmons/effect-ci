import * as CI from "@effect-ci/ci"

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("pnpm lint")
})

export const test = CI.step("test", function* () {
  const workspace = yield* lint

  return yield* workspace.exec("pnpm test")
})

export const build = CI.step("build", function* () {
  const workspace = yield* test

  yield* workspace.exec("pnpm build")
})

export default CI.on(["Push", "PullRequest", "MergeQueue"], build)
