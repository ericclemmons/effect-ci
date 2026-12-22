import * as CI from "@effect-ci/ci"

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

export const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run build")
})

export default CI.on(["Push", "PullRequest", "MergeQueue"], CI.all([lint, test, build]))
