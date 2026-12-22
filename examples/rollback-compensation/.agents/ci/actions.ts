import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout for compensation", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

const rollback = CI.step("redeploy previous version", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo rollback")
})

export const deploy = CI.step("deploy with retries", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo deploy")
}, { retries: { limit: 2, delay: 0 } }).pipe(CI.rollback(rollback))

export const test = CI.step("test", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo test")
})
