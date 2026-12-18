import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  const workspace = yield* source.checkout()

  return workspace.directory("app")
})

export interface InstallOptions {
  /** Fail instead of downloading a package that is not already cached. */
  readonly offline?: boolean
}

export const install = (options: InstallOptions = {}) => CI.step("install", function* () {
  const workspace = yield* checkout
  // Keep npm's download cache in .effect-ci/cache, which CI saves and restores between runs.
  const cache = 'npm_config_cache="$PWD/.effect-ci/cache/npm"'
  return yield* workspace.exec(`${cache} npm ci${options.offline ? " --offline" : ""}`)
})

export const verify = (options: InstallOptions = {}) => CI.step("verify", function* () {
  const workspace = yield* install(options)
  return yield* workspace.exec("npm run verify")
})
