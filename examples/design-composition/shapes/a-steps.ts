import * as CI from "effect-ci"
import * as Slack from "effect-ci/slack"

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("pnpm lint")
})

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("pnpm build")
})

const rollback = CI.step("rollback", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec('echo "triggered the rollback"')
})

export const deploy = CI.step("deploy", function* () {
  const [, output] = yield* CI.all([lint, build])

  yield* CI.approval({ title: "Ship it?", summary: "Lint and build passed." })
  // Commands after this line see process.env.CLOUDFLARE_API_TOKEN.
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  return yield* output.exec("cf deploy")
}).pipe(CI.rollback(rollback))

export const smoke = CI.step("smoke", function* () {
  const workspace = yield* CI.workspace

  // Fails on purpose after a second, so the deploy rolls back.
  yield* workspace.exec("sleep 1 && exit 1")
})

export default CI.workflow("walkthrough", function* () {
  yield* deploy
  yield* smoke
}).pipe(CI.provide(Slack.layer({ channel: "#deploys" })))
