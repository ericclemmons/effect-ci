import * as CI from "@effect-ci/ci"

export const build = CI.action("build", function* () {
  const workspace = yield* CI.workspace
  return () => workspace.exec("npm run build")
})

export const deploy = CI.action("deploy", () => function* () {
  const workspace = yield* build()
  const approval = yield* CI.Approval

  yield* approval.request({
    title: "Approve the production deployment?",
    summary: "Build passed. Approve to run the no-op production deployment.",
  })
  return yield* workspace.exec("echo npx cf deploy")
})
