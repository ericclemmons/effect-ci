import * as CI from "@effect-ci/ci"

export const build = CI.step("build", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()

  return yield* workspace.exec("echo built")
})

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* build

  yield* workspace.exec("echo cf preview")
  yield* CI.approval({ title: "Ship it?", summary: "The preview is up." })
  yield* workspace.exec("echo cf deploy")
})

export const announce = CI.step("announce", function* () {
  const workspace = yield* build

  yield* workspace.exec("echo announced")
})

export default CI.on({
  Push: function* ({ branch }) {
    yield* build
    if (branch === "main") {
      yield* deploy
      yield* CI.approval({ title: "Announce it?", summary: "The deploy is live." })
      yield* announce
    }
  },
  MergeQueue: () => build,
})
