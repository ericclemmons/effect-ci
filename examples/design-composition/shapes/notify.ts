import * as CI from "effect-ci"
import * as Discord from "effect-ci/discord"
import * as GitHub from "effect-ci/github"
import * as Slack from "effect-ci/slack"

import { deploy, smoke } from "./a-steps.ts"

// A notifier of your own: post each finished run to an ntfy topic.
const ntfy = CI.notifier("ntfy", async (event) => {
  const text = CI.RunEvent.$match(event, {
    Started: () => undefined,
    StepFinished: () => undefined,
    ApprovalRequested: ({ title, url }) => `⏸ ${title} ${url}`,
    ApprovalResolved: () => undefined,
    Finished: ({ workflow, conclusion, url }) => `${workflow}: ${conclusion} ${url}`,
  })

  if (text) {
    await fetch("https://ntfy.sh/walkthrough-deploys", { method: "POST", body: text })
  }
})

export default CI.workflow("walkthrough", function* () {
  yield* deploy
  yield* smoke
}).pipe(CI.provide(Slack.layer({ channel: "#deploys" }), Discord.layer, GitHub.checks, ntfy))
