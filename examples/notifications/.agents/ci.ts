import * as CI from "effect-ci"
import * as Discord from "effect-ci/discord"
import * as Slack from "effect-ci/slack"

export const lint = CI.step("lint", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()

  yield* workspace.exec("npm run lint")
})

export const build = CI.step("build", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()

  return yield* workspace.exec("npm run build")
})

export const deploy = CI.step("deploy", function* () {
  const approval = yield* CI.Approval
  const [, output] = yield* CI.all([lint, build])

  yield* approval.request({ title: "Ship it?", summary: "Lint and build passed." })
  yield* output.exec("echo deployed dist/index.js")
})

export default CI.on({
  Push: function* () {
    yield* CI.all([lint, build])
    yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  MergeQueue: CI.all([lint, build]),
}).pipe(CI.provide(Slack.layer({ channel: "#deploys" }), Discord.layer({ webhook: "https://discord.com/api/webhooks/123" })))
