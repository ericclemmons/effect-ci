// The page's example app: lint and build, then a deploy that asks first, on main only. The
// plan and the approvals window show the same two files.
export const steps = `import * as CI from "effect-ci"

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("pnpm lint")
})

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("pnpm build")
})`
export const ci = (importLine = "", layer = "") => `import * as CI from "effect-ci"
${importLine}import { build, lint } from "./ci.steps.ts"

const deploy = CI.step("deploy", function* () {
  const approval = yield* CI.Approval
  const [, workspace] = yield* CI.all([lint, build])

  yield* approval.request({ title: "Ship it?" })
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  yield* workspace.exec("pnpm exec cf deploy --prebuilt")
})

export default CI.on({
  Push: function* () {
    yield* CI.all([lint, build])
    yield* deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  MergeQueue: CI.all([lint, build]),
})${layer}`
