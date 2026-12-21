import * as CI from "@effect-ci/ci"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("echo lint")
})

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace
  return yield* workspace.exec("echo build")
})

export default CI.on({
  Push: function* ({ branch }) {
    const [, workspace] = yield* CI.all([lint, build])

    // On main, ask first; the deploy runs only once it is approved.
    if (branch === "main") {
      const approval = yield* CI.Approval
      yield* approval.request({ title: "Ship it?", summary: "Lint and build passed." })
      yield* workspace.exec("echo deploy")
    }
  },
  MergeQueue: () => CI.all([lint, build]),
})
