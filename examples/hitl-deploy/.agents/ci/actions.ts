import * as CI from "@effect-ci/ci"

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace
  return yield* workspace.exec("npm run build")
})

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* build
  const approval = yield* CI.Approval

  yield* approval.request({
    title: "Approve the production deployment?",
    summary: "Build passed. Approve to run the no-op production deployment.",
  })
  return yield* workspace.exec("echo npx cf deploy")
})
