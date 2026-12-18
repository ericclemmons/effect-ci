import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("npm ci")
})

export const build = CI.step("build applications", function* () {
  let workspace = yield* install

  workspace = yield* workspace.exec(
    "cd apps/backend && npx cf build --mode production",
  )

  return yield* workspace.exec(
    "cd apps/frontend && npx cf build --mode production",
  )
})

const deployBackend = CI.step("deploy backend", function* () {
  const workspace = yield* build

  return yield* workspace.exec(
    "cd apps/backend && npx cf deploy --prebuilt --mode production --dry-run",
  )
})

const deployFrontend = CI.step("deploy frontend", function* () {
  const workspace = yield* deployBackend

  return yield* workspace.exec(
    "cd apps/frontend && npx cf deploy --prebuilt --mode production --dry-run",
  )
})

export const deploy = CI.step("deploy", function* () {
  yield* deployBackend

  return yield* deployFrontend
})
