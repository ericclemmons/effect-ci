import * as CI from "@effect-ci/ci"

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

const publish = CI.step("publish", function* () {
  const workspace = yield* checkout
  const built = yield* workspace.exec("mkdir -p dist && printf artifact-policy > dist/proof.txt")
  return yield* CI.Artifact.publish(built, { name: "proof", paths: ["dist/proof.txt"] })
}).pipe(CI.timeout(120000), CI.retry({ times: 1 }))

const checkpoint = CI.step("checkpoint", function* () {
  const artifact = yield* publish
  const workspace = yield* CI.Artifact.restore(artifact)
  return yield* workspace.checkpoint("restored-artifact")
}).pipe(CI.timeout(120000))

const verify = CI.step("verify", function* () {
  const revision = yield* checkpoint
  const workspace = yield* revision.restore()
  yield* workspace.exec('test "$(cat dist/proof.txt)" = artifact-policy && echo artifact-policy-verified')
})

// Host-only adapter regression; no deployment or external side effects.
export default CI.on({ Push: verify })
