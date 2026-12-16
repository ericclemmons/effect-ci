import * as CI from "@effect-ci/ci"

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

  yield* CI.env("NPM_TOKEN")
  return yield* workspace.exec("npm stage publish *.tgz --userconfig ci.npmrc --json > stage.json")
})

export const approve = CI.step("approve", function* () {
  const approval = yield* CI.Approval
  const workspace = yield* stage
  const json = yield* workspace.readFile("stage.json")
  const staged: Record<string, { id?: string, stageId?: string }> = JSON.parse(json ?? "{}")
  const [{ id, stageId } = {}] = Object.values(staged)

  yield* approval.request({
    title: "Publish to npm?",
    summary: `npm staged ${id}. Approve it with npm 2FA here, or later on npmjs.com under Staged Packages.`,
    command: ["npm", "stage", "approve", `${stageId}`],
  })
})

export default CI.workflow("npm-publish", function* () {
  yield* approve
})
