import * as CI from "effect-ci"
import * as Effect from "effect/Effect"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run build")
})

// Your own ~/.ssh/id_ed25519.pub: nobody has the other half of this one.
const people = CI.trust({
  sam: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG3UmyXMCIEjzPDgmrMMCjw0qWmjy5OGmG/51TVzmYXU",
})

// A pass of these on Sam's machine counts on the host. The build always runs there.
const quick = CI.all([lint, test]).pipe(Effect.provide([CI.signed, people]))

export default CI.on(["Push", "MergeQueue"], CI.all([quick, build]))
