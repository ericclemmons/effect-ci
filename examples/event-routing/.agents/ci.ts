import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

// Push work needs the tree: it checks out, so it runs in a Container.
const test = CI.step("test", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec("echo test")
})

// No tree: this step never checks out.
const announce = (flag: string) => CI.step(`announce ${flag}`, function* () {
  const topic = Redacted.value(yield* CI.secret("NTFY_TOPIC"))
  yield* Effect.promise(() => fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: `🚩 ${flag} is live` }))
  yield* Effect.logInfo(`announced ${flag}`)
})

export default CI.on("event-routing", {
  Push: () => test,
  MergeQueue: () => test,
  WorkersAlert: ({ worker }) => CI.step("page", function* () {
    const workspace = yield* (yield* CI.Source).checkout()
    yield* workspace.exec(`echo paging for ${worker}`)
  }),
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : CI.ignore,
})
