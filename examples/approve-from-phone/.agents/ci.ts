import * as CI from "@effect-ci/ci"
import * as GoogleChat from "@effect-ci/ci/google-chat"
import * as Ntfy from "@effect-ci/ci/ntfy"
import * as Slack from "@effect-ci/ci/slack"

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

export default CI.on({
  Push: function* () {
    yield* build
    yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  MergeQueue: build,
}).pipe(CI.provide(
  ...(process.env.NTFY_TOPIC ? [Ntfy.layer({ topic: process.env.NTFY_TOPIC })] : []),
  GoogleChat.layer,
  Slack.layer({ channel: "#deploys" }),
))
