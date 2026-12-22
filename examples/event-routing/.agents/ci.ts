import * as CI from "@effect-ci/ci"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

// Push work needs the tree: it checks out, so it runs in a Container.
const test = CI.step("test", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec("echo test")
})

// No tree: this step never checks out.
const announce = (flag: string) => CI.step(`announce ${flag}`, function* () {
  const topic = Redacted.value(yield* Config.Redacted("NTFY_TOPIC"))
  yield* Effect.promise(() => fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: `🚩 ${flag} is live` }))
  yield* Effect.logInfo(`announced ${flag}`)
})

// Your own event: a signed POST with "type": "webhook", decoded with Schema.
export const Rollback = Schema.Struct({ version: Schema.String })
const rollback = (body: unknown) => CI.step("rollback", function* () {
  const { version } = yield* Schema.decodeUnknownEffect(Rollback)(body)
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec(`echo rolling back to ${version}`)
})

export default CI.on({
  Push: () => test,
  MergeQueue: () => test,
  WorkersAlert: ({ worker }) => CI.step("page", function* () {
    const workspace = yield* (yield* CI.Source).checkout()
    yield* workspace.exec(`echo paging for ${worker}`)
  }),
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : CI.ignore,
  Webhook: ({ name, body }) => name === "rollback" ? rollback(body) : CI.ignore,
})
