import * as CI from "effect-ci"
import * as Slack from "effect-ci/slack"

const deploy = CI.exec("deploy", "cf deploy").pipe(
  CI.withEnv("CLOUDFLARE_API_TOKEN"),
  CI.undo(CI.exec("rollback", 'echo "triggered the rollback"')),
)

export default CI.pipeline(
  "walkthrough",
  CI.checkout,
  CI.exec("install", "pnpm install"),
  CI.fork({ lint: CI.exec("lint", "pnpm lint"), build: CI.exec("build", "pnpm build") }, "build"),
  CI.approve({ title: "Ship it?", summary: "Lint and build passed." }),
  deploy,
  // Fails on purpose after a second, so the deploy rolls back.
  CI.exec("smoke", "sleep 1 && exit 1"),
).pipe(CI.provide(Slack.layer({ channel: "#deploys" })))
