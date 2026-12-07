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
  // Keep npm's download cache in .effect-ci/cache, which CI saves and restores between runs.
  const cache = 'npm_config_cache="$PWD/.effect-ci/cache/npm"'
  return yield* workspace.exec(`${cache} npm ci${options.offline ? " --offline" : ""}`, { cache: false })
})

export const verify = CI.action("verify", () => function* (
  options: InstallOptions = {},
) {
  const workspace = yield* install(options)
  return yield* workspace.exec("npm run verify")
})
