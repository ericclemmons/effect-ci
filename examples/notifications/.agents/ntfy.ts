import * as CI from "@effect-ci/ci"

import { build, deploy, lint } from "./ci.ts"

// A notifier of your own: post when the run waits for you, and when it ends.
const ntfy = CI.notifier("ntfy", async (event) => {
  const text = CI.RunEvent.$match(event, {
    Started: () => undefined,
    StepStarted: () => undefined,
    StepFinished: () => undefined,
    ApprovalRequested: ({ title }) => `⏸ ${title}`,
    ApprovalResolved: () => undefined,
    Finished: ({ workflow, conclusion }) => `${workflow}: ${conclusion}`,
  })

  if (text && process.env.NTFY_TOPIC) {
    await fetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}`, { method: "POST", body: text })
  }
})

export default CI.on({
  Push: function* () {
    yield* CI.all([lint, build])
    yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
}).pipe(CI.provide(ntfy))
