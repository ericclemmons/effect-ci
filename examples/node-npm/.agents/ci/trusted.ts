import * as CI from "effect-ci"

// Your own ~/.ssh/id_ed25519.pub: nobody has the other half of this one.
const people = {
  sam: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG3UmyXMCIEjzPDgmrMMCjw0qWmjy5OGmG/51TVzmYXU",
}

// It passed on Sam's machine: the host doesn't run it again.
const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
}).pipe(CI.trusted(people))

const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm test")
})

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run build")
})

export default CI.on(["Push", "MergeQueue"], CI.all([lint, test, build]))
