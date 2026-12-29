import * as CI from "effect-ci"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

const checks = CI.all([lint, test])

export const queue = CI.mergeQueue({ branches: ["main", "staging"], concurrency: 4 })

export default CI.on({
  Push: checks,
  // What a commit passes before it lands: everything for main, lint alone for staging.
  MergeQueue: ({ base }) => (base === "main" ? checks : lint),
}).pipe(CI.provide(queue))
