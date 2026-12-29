import * as CI from "effect-ci"
import * as Effect from "effect/Effect"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

const checks = CI.all([lint, test])

const deploy = CI.step("deploy", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run build")
})

const askAgent = CI.step("ask agent", function* () {
  const workspace = yield* CI.workspace
  // { run, checks: [{ check, error, lines }] }
  yield* CI.env("EFFECT_CI_FAILURE")
  yield* CI.env("AGENT_URL")

  yield* workspace.exec("node scripts/ask-agent.mjs")
})

const main = CI.workflow("main", function* () {
  yield* checks.pipe(Effect.tapError(() => askAgent))
  // Still red after the agent was asked, so this waits for its fix.
  yield* deploy
})

export default CI.on({
  Push: ({ ref }) => (ref === "refs/heads/main" ? main : checks),
})
