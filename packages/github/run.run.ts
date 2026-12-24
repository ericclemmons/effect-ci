import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import type { RuntimeEvent, WorkflowPlan } from "@effect-ci/ci"
import { Reporter } from "@effect-ci/github"
import { jobClient, jobReport } from "./src/job-reporting.ts"

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)

  return value
}

const runtime = fileURLToPath(new URL("../cli/src/effect-ci.ts", import.meta.url))
const actions: unknown = JSON.parse(process.env.EFFECT_CI_ACTIONS ?? "[]")
if (!Array.isArray(actions) || actions.some(name => typeof name !== "string" || !name || name.startsWith("-"))) {
  throw new Error("EFFECT_CI_ACTIONS must be a JSON array of action names")
}
// One of several jobs (EFFECT_CI_GROUP) runs only its actions, but names their checks as the whole workflow
// does, so a pull request shows the same checks however many jobs ran them.
const groupName = process.env.EFFECT_CI_GROUP
const group = groupName && !process.env.DRY_RUN ? await (async () => {
  const child = spawn(process.execPath, [runtime, "--workflow", required("EFFECT_CI_WORKFLOW"), "plan"], {
    env: { ...process.env, EFFECT_CI_EVENT_FD: "3" },
    stdio: ["inherit", "ignore", "inherit", "pipe"],
  })
  const exit = new Promise<number | null>((resolve, reject) => child.once("error", reject).once("exit", resolve))
  let whole: { workflowId: string; plan: WorkflowPlan } | undefined
  for await (const line of createInterface({ input: child.stdio[3] as Readable })) {
    const event = JSON.parse(line) as RuntimeEvent
    if (event.type === "workflow.plan") whole = { workflowId: event.workflowId, plan: event.plan }
  }
  const code = await exit
  if (code !== 0 || !whole) throw new Error(`Effect CI couldn't plan the whole workflow (exit ${code})`)
  const own = new Set(whole.plan.nodes.filter(node => node.target && actions.includes(node.target)).map(node => node.id))
  return { name: groupName, workflowId: whole.workflowId, plan: whole.plan, own }
})() : undefined

const reporter = new Reporter({
  executionEnvironment: process.env.GITHUB_ACTIONS === "true" ? "GitHub Actions" : "Local",
  token: required("GITHUB_TOKEN"),
  repository: required("GITHUB_REPOSITORY"),
  sha: required("EFFECT_CI_SHA"),
  ...(process.env.EFFECT_CI_APP_SLUG ? { appSlug: process.env.EFFECT_CI_APP_SLUG } : {}),
  ...(process.env.EFFECT_CI_DETAILS_URL
    ? { detailsUrl: process.env.EFFECT_CI_DETAILS_URL }
    : {}),
  ...(process.env.EFFECT_CI_EXTERNAL_ID
    ? { externalId: process.env.EFFECT_CI_EXTERNAL_ID }
    : {}),
  ...(group ? { group } : {}),
}, jobClient())
const report = jobReport(reporter)
const child = spawn(process.execPath, [
  runtime,
  "--workflow",
  required("EFFECT_CI_WORKFLOW"),
  process.env.DRY_RUN ? "plan" : "run",
  ...actions,
], {
  env: { ...process.env, EFFECT_CI_EVENT_FD: "3" },
  stdio: ["inherit", "inherit", "inherit", "pipe"],
})
const eventStream = child.stdio[3] as Readable | null

if (!eventStream) throw new Error("Effect CI event stream is unavailable")

let streamError: unknown, undelivered: unknown
const reporting = (async () => {
  const lines = createInterface({ input: eventStream })

  for await (const line of lines) {
    const event = JSON.parse(line) as RuntimeEvent
    await report.event(event).catch((error: unknown) => { undelivered = error })
  }
})().catch((error: unknown) => {
  streamError = error
  child.kill("SIGTERM")
})

const exitCode = await new Promise<number>((resolve, reject) => {
  child.once("error", reject)
  child.once("exit", (code) => resolve(code ?? 1))
})

await reporting

if (!reporter.isComplete && !undelivered) await report.abort().catch((error: unknown) => { undelivered = error })
if (undelivered) console.error((undelivered as Error).message)
if (streamError) throw streamError
if (exitCode !== 0) throw new Error(`Effect CI exited with code ${exitCode}`)
if (undelivered) throw undelivered

// A plan reports no checks, so only a run can show that nothing ran.
if (process.env.EFFECT_CI_REQUIRE_STEPS && !process.env.DRY_RUN && reporter.size === 0) {
  throw new Error(`No step ran for the event ${process.env.EFFECT_CI_EVENT}: the workflow doesn't handle it`)
}
console.log(`Effect CI completed with ${reporter.size} checks`)
