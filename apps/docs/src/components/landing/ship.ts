// The page's example app. The merge queue runs the checks, a push to main only deploys, and any other branch
// runs the checks. The plan, the approvals window and the YAML comparison show these files.
const step = (name: string, command: string, more = "") => `export const ${name} = CI.step("${name}", function* () {
  const workspace = yield* CI.workspace

  ${more}yield* workspace.exec("${command}")
})`
// The alert is outside text, so it goes in as data and never into the command.
const agent = `

export const agent = (prompt: string) => CI.step("agent", function* () {
  const workspace = yield* CI.workspace

  yield* CI.env("EFFECT_CI_EVENT_PAYLOAD")
  yield* workspace.exec(\`pnpm agent "\${prompt}"\`)
})`
/** ci.steps.ts. With `ask`, the deploy asks first; with `agents`, a step can start one. */
export const steps = (ask = false, agents = false) => `import * as CI from "effect-ci"

${step("lint", "pnpm lint")}

${step("test", "pnpm test")}

${step("build", "pnpm build", "return ")}

export const checks = CI.all([lint, test, build])

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* build
${ask ? `
  yield* CI.approval({ title: "Ship it?" })
` : ""}
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  yield* workspace.exec("pnpm exec cf deploy --prebuilt")
})${agents ? agent : ""}`
/** ci.ts: only the events. */
export const ci = (importLine = "", layer = "") => `import * as CI from "effect-ci"
${importLine}import { checks, deploy } from "./ci.steps.ts"

export default CI.on({
  MergeQueue: checks,
  Push: ({ branch }) => branch === "main" ? deploy : checks,
})${layer}`
