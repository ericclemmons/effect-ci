import * as CI from "@effect-ci/ci"

export const commands = {
  install: "pnpm install --ignore-workspace --frozen-lockfile",
  lint: "pnpm lint",
  test: "pnpm test",
  build: "pnpm build",
}

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

const install = CI.action("install", () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec(commands.install, { cache: false })
})

export const lint = CI.action("lint", () => function* () {
  const workspace = yield* install()
  return yield* workspace.exec(commands.lint)
})

export const test = CI.action("test", function* () {
  const workspace = yield* lint()
  return () => workspace.exec(commands.test)
})

export const build = CI.action("build", function* () {
  const workspace = yield* test()
  return () => workspace.exec(commands.build)
})
