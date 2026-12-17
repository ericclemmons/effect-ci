import * as CI from "@effect-ci/ci"

import { deploy } from "./ci.ts"

// A notifier of your own: post when the run waits for you, and when it ends.
const ntfy = CI.notifier("ntfy", async (event) => {
  const text = CI.RunEvent.$match(event, {
    Started: () => undefined,
    StepFinished: () => undefined,
    ApprovalRequested: ({ title }) => `⏸ ${title}`,
    ApprovalResolved: () => undefined,
    Finished: ({ workflow, conclusion }) => `${workflow}: ${conclusion}`,
  })

  if (text) {
    await fetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}`, { method: "POST", body: text })
  }
})

export default CI.workflow("ntfy", function* () {
  yield* deploy
}).pipe(CI.provide(ntfy))
