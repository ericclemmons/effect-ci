import * as CI from "@effect-ci/ci"

export const test = CI.step("test", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  yield* workspace.exec("node --test")
}, {
  concurrency: {
    group: event => `test-${event.ref ?? "local"}`,
    cancelInProgress: true,
  },
})

export const workflow = CI.workflow("branch-tests", function* () {
  yield* test
})

// The host keeps this coordinator for the repository's lifetime.
const coordinator = CI.makeStepCoordinator()
export const onPush = (ref: string, source: CI.SourceService) =>
  CI.runPromise(workflow, { coordinator, source, event: { type: "push", ref } })
