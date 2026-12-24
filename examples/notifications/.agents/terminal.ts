import * as CI from "effect-ci"

import { build, deploy, lint } from "./ci.ts"

// A notifier of your own: say when the run waits for you, and when it ends.
const terminal = CI.notifier("terminal", async (event) => {
  const text = CI.RunEvent.$match(event, {
    Started: () => undefined,
    StepStarted: () => undefined,
    StepFinished: () => undefined,
    ApprovalRequested: ({ title }) => `⏸ ${title}`,
    ApprovalResolved: () => undefined,
    Finished: ({ workflow, conclusion }) => `${workflow}: ${conclusion}`,
  })

  // Not stdout: agents read the run there, as JSON.
  if (text) console.error(text)
})

export default CI.on({
  Push: function* () {
    yield* CI.all([lint, build])
    yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
}).pipe(CI.provide(terminal))
