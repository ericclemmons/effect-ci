import * as CI from "@effect-ci/ci"
import * as Config from "effect/Config"

export const build = CI.step("build", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()

  return yield* workspace.exec("npm run build")
})

export const test = CI.step("test", function* () {
  const workspace = yield* build

  return yield* workspace.exec("npm test")
})

export const pack = CI.step("pack", function* () {
  const workspace = yield* test

  return yield* workspace.exec("npm pack")
})

export const stage = CI.step("stage", function* () {
  const workspace = yield* pack

  return yield* workspace.exec("npm stage publish *.tgz --userconfig ci.npmrc --json > stage.json").pipe(
    CI.env({ NPM_TOKEN: Config.Redacted("NPM_TOKEN") }),
  )
})

export const approve = CI.step("approve", function* () {
  const workspace = yield* stage
  const json = yield* workspace.readFile("stage.json")
  const staged: Record<string, { id?: string, stageId?: string }> = JSON.parse(json ?? "{}")
  const [{ id, stageId } = {}] = Object.values(staged)

  yield* CI.approval({
    title: "Publish to npm?",
    summary: `npm staged ${id}. Approve it with npm 2FA here, or later on npmjs.com under Staged Packages.`,
    command: ["npm", "stage", "approve", `${stageId}`],
  })
})

export default CI.on({
  Push: function* () {
    yield* pack
    yield* CI.when(CI.Condition.ref("refs/heads/main"), approve)
  },
  MergeQueue: () => pack,
})
