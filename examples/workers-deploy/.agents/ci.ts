import * as CI from "@effect-ci/ci"

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

export const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("npm run build")
})

const deploy = CI.step("deploy", function* () {
  const workspace = yield* build
  yield* CI.env("CLOUDFLARE_API_TOKEN")

  return yield* workspace.exec("npm run deploy")
})

const smoke = CI.step("smoke", function* () {
  const workspace = yield* deploy

  yield* workspace.exec("npm run smoke")
})

const checks = CI.all([lint, test, build])

const release = CI.workflow("release", function* () {
  yield* CI.all([lint, test])
  yield* smoke
})

export const schedule = "0 3 * * *"

export const nightly = CI.workflow("nightly", function* () {
  yield* checks
})

export default CI.on({
  // Only main deploys.
  Push: ({ branch }) => (branch === "main" ? release : checks),
  PullRequest: checks,
  // A commit waiting to land on main: check it, deploy after it lands (its Push).
  MergeQueue: checks,
  Schedule: nightly,
})
