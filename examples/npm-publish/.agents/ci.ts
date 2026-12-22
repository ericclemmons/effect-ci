import * as CI from "@effect-ci/ci"
import * as Schema from "effect/Schema"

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
  return yield* workspace.exec("node scripts/stage.mjs > stage.json")
})

const Stage = Schema.Struct({ id: Schema.String, stageId: Schema.optional(Schema.String) })

export const approve = CI.step("approve", function* () {
  const workspace = yield* stage
  const { id, stageId } = yield* workspace.readJson("stage.json", Stage).pipe(
    CI.whenPlanning(() => ({ id: "<package>", stageId: "<stage ID>" })),
  )
  // Without a stage, npm already published it.
  if (!stageId) return

  yield* CI.approval({
    title: "Publish to npm?",
    summary: `npm staged ${id}. Approve it with npm 2FA here, or later on npmjs.com under Staged Packages.`,
    command: ["npm", "stage", "approve", stageId],
  })
})

export default CI.on({
  Push: function* () {
    yield* pack
    yield* approve.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  MergeQueue: pack,
})
