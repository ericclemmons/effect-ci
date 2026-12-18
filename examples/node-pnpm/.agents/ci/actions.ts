import * as CI from "@effect-ci/ci"

export const commands = {
  install: "pnpm install --ignore-workspace --frozen-lockfile",
  lint: "pnpm lint",
  test: "pnpm test",
  build: "pnpm build",
}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec(commands.install)
})

export const lint = CI.step("lint", function* () {
  const workspace = yield* install
  return yield* workspace.exec(commands.lint)
})

export const test = CI.step("test", function* () {
  const workspace = yield* lint
  return yield* workspace.exec(commands.test)
})

export const build = CI.step("build", function* () {
  const workspace = yield* test
  return yield* workspace.exec(commands.build)
})
