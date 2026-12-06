import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

export const install = CI.action("install", () => function* () {
  const workspace = yield* checkout()
  const npm = yield* CI.PackageManager.JavaScript(workspace)

  return yield* npm.install()
})

export const build = CI.action("build applications", () => function* () {
  let workspace = yield* install()

  workspace = yield* workspace.exec(
    "cd apps/backend && npx cf build --mode production",
  )

  return yield* workspace.exec(
    "cd apps/frontend && npx cf build --mode production",
  )
})

const deployBackend = CI.action("deploy backend", () => function* () {
  const workspace = yield* build()

  return yield* workspace.exec(
    "cd apps/backend && npx cf deploy --prebuilt --mode production --dry-run",
    { cache: false },
  )
})

const deployFrontend = CI.action("deploy frontend", () => function* () {
  const workspace = yield* deployBackend()

  return yield* workspace.exec(
    "cd apps/frontend && npx cf deploy --prebuilt --mode production --dry-run",
    { cache: false },
  )
})

export const deploy = CI.action("deploy", () => function* () {
  yield* deployBackend()

  return yield* deployFrontend()
})
