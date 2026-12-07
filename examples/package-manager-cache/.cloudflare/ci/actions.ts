import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return function* () {
    const workspace = yield* source.checkout()

    return workspace.directory("app")
  }
})

export interface InstallOptions {
  /** Fail instead of downloading a package that is not already cached. */
  readonly offline?: boolean
}

export const install = CI.action("install", () => function* (
  options: InstallOptions = {},
) {
  const workspace = yield* checkout()
  return yield* workspace.exec(options.offline ? "npm ci --offline" : "npm ci", { cache: false })
})

export const verify = CI.action("verify", () => function* (
  options: InstallOptions = {},
) {
  const workspace = yield* install(options)
  return yield* workspace.exec("npm run verify")
})
