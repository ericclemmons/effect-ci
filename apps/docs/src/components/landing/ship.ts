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

const checks = CI.all([lint, build])

const deploy = CI.step("deploy", function* () {
  const approval = yield* CI.Approval
  const [, workspace] = yield* checks

  yield* approval.request({ title: "Ship it?" })
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  yield* workspace.exec("pnpm exec cf deploy --prebuilt")
})

const onMain = CI.Condition.ref("refs/heads/main")

export default CI.on({
  MergeQueue: checks,
  Push: CI.all([checks, deploy.pipe(CI.when(onMain))]),
})${layer}`
