import * as CI from "@effect-ci/ci"
export const checkout = CI.step("prepare", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})
export const test = CI.step("worker-tests", function* () {
  const workspace = yield* checkout
  yield* workspace.exec("env -i PATH=/usr/local/bin:/usr/bin:/bin node --test worker.test.mjs")
})
// Deliberately ordinary work: a signed test result must not skip the build.
export const build = CI.step("build", function* () {
  yield* test
  const workspace = yield* checkout
  return yield* workspace.exec("cp worker.mjs candidate.mjs")
})
export default CI.on({
  Push: () => build,
  MergeQueue: () => build,
  Dispatch: () => build,
})
