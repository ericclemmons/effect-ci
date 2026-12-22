import * as CI from "@effect-ci/ci"

// Each branch deploys one at a time; a new push cancels that branch's earlier deploy.
const group = (event: CI.Event) => `deploy-${event.ref}`

export const deploy = CI.step("deploy", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()

  yield* workspace.exec("npm run deploy")
}).pipe(CI.concurrency(group))

export const workflow = CI.workflow("deploy", function* () {
  const runs = yield* CI.runs(group)

  yield* CI.all(runs.map((run) => run.cancel))
  yield* deploy
})

// The host keeps one coordinator per repository and passes it to every run.
const coordinator = CI.makeStepCoordinator()

export const onPush = (ref: string, source: CI.SourceService) =>
  CI.runPromise(workflow, { coordinator, source, event: CI.Event.Push({ ref, raw: { provider: "github" } }) })
