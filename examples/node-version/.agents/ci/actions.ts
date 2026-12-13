import * as CI from "@effect-ci/ci"

export const installNode = CI.action("install node", function* () {
  const source = yield* CI.Source
  return function* () {
    const workspace = yield* source.checkout
    const node = yield* CI.Toolchain.node(workspace)
    return yield* node.install
  }
})

export const verifyNode = CI.action("verify node", () => function* () {
  const workspace = yield* installNode()
  const node = yield* CI.Toolchain.node(workspace)

  return yield* node.exec(
    `node -e "if (process.version !== 'v${node.version}') process.exit(1)"`,
  )
})
