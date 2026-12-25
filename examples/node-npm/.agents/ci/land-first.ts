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

// Only after the checks: a red main deploys nothing.
const deploy = CI.step("deploy", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run build")
})

const release = CI.workflow("release", function* () {
  yield* checks
  yield* deploy
})

const askAgent = CI.step("ask the agent to fix main", function* () {
  const workspace = yield* CI.workspace
  // { commit, failed: [{ check, error }], run, inARow }
  yield* CI.env("EFFECT_CI_EVENT_PAYLOAD")
  yield* CI.env("AGENT_URL")

  yield* workspace.exec("node scripts/ask-agent.mjs")
})

export default CI.on({
  Push: ({ branch }) => (branch === "main" ? release : checks),
  // Three red commits in a row: a person's turn.
  MainFailed: ({ inARow }) => (inARow < 3 ? askAgent : Effect.void),
}).pipe(CI.provide(CI.landFirst))
