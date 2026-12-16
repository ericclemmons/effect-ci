import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

export const test = CI.check("test", function* () {
  const workspace = yield* CI.workspace

  return function* () {
    yield* workspace.exec("npm test")
  }
})

export const build = CI.action("build", function* () {
  const workspace = yield* CI.workspace

  return function* () {
    return yield* workspace.exec("npm run build")
  }
})

const deploy = CI.action("deploy", function* () {
  return function* (workspace: CI.Workspace) {
    return yield* workspace.exec("npm run deploy")
  }
})

export const schedule = "0 3 * * *"

export const nightly = CI.workflow("nightly", function* () {
  yield* CI.all([test(), build()])
})

const release = CI.workflow("release", function* () {
  const [, workspace] = yield* CI.all([test(), build()])

  yield* deploy(workspace)
})

export default CI.workflow("ci", function* ({ event }) {
  yield* CI.Event.$match(event, {
    Push: ({ ref }) => (ref === "refs/heads/main" ? release : Effect.void),
    PullRequest: () => release,
    Dispatch: () => release,
    Schedule: () => nightly,
    Other: () => Effect.void,
  })
})
