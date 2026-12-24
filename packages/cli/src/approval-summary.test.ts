// An approval needs only a title: every prompt shows the title alone when there is no summary.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import { agentApprovalHint, pushApprovalOf, pushApprovalText } from "./approvals.ts"

const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))

test("a workflow may ask with a title alone; an agent sees the title and how to answer", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-approval-summary-"))
  try {
    writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
      export default CI.workflow("ship", function* () {
        const approval = yield* CI.Approval
        yield* approval.request({ title: "Ship it?" })
      })`)
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"],
      { cwd: root, encoding: "utf8", timeout: 30000, env: { ...process.env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", ...env } })
    const waiting = run({})
    assert.notEqual(waiting.status, 0)
    assert.match(waiting.stderr + waiting.stdout, /Ship it\?/)
    assert.doesNotMatch(waiting.stderr + waiting.stdout, /undefined/)
    const approved = run({ EFFECT_CI_APPROVAL: "approved" })
    assert.equal(approved.status, 0, approved.stderr)
    assert.match(approved.stdout, /✓ Ship it\?/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a hosted run reports its request for the host to ask, with no CI_APPROVAL_UNAVAILABLE error line", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-approval-hosted-"))
  try {
    writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
      export default CI.workflow("ship", function* () {
        const approval = yield* CI.Approval
        yield* approval.request({ title: "Ship it?", summary: "Lint and build passed." })
      })`)
    const hosted = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"],
      { cwd: root, encoding: "utf8", timeout: 30000, env: { ...process.env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1",
        EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_HOST_WORKSPACE: "1" } })
    const output = hosted.stderr + hosted.stdout
    // The approval exit (ExitCode.approval) and the request line are what the host asks from.
    assert.equal(hosted.status, 4, output)
    assert.match(hosted.stderr, new RegExp(`^${CIInternal.approvalRequestMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\{"stepId":"ship approval","title":"Ship it\\?"`, "m"))
    assert.doesNotMatch(output, /CI_APPROVAL_UNAVAILABLE|No approval handler/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a hosted run names the channel its workflow's Slack.layer posts to, for the host to ask there, and doesn't ask for the token", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-approval-slack-"))
  try {
    writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
      import * as Slack from ${JSON.stringify(fileURLToPath(new URL("../../ci/src/slack.ts", import.meta.url)))}
      const ship = CI.step("ship", function* () { yield* (yield* CI.Approval).request({ title: "Ship it?" }) })
      export default CI.workflow("ship", function* () { yield* ship }).pipe(CI.provide(Slack.layer({ channel: "#deploys" })))`)
    const hosted = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"],
      { cwd: root, encoding: "utf8", timeout: 30000, env: { ...process.env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", SLACK_BOT_TOKEN: "",
        EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_HOST_WORKSPACE: "1" } })
    assert.equal(hosted.status, 4, hosted.stderr)
    const line = hosted.stderr.split("\n").find(line => line.startsWith(CIInternal.approvalRequestMarker))!
    assert.equal(JSON.parse(line.slice(CIInternal.approvalRequestMarker.length)).slack, "#deploys")
    assert.doesNotMatch(hosted.stderr + hosted.stdout, /SLACK_BOT_TOKEN/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("the agent hint, a pushed run's prompt and its answer line need no summary", () => {
  assert.equal(agentApprovalHint({ stepId: "deploy", title: "Ship it?", summary: "" }, "ci run").split("\n")[1]?.startsWith("🤖"), true)
  const line = `${CIInternal.pushApprovalMarker}${JSON.stringify({ requestId: "r1", stepId: "deploy", title: "Ship it?", summary: "",
    url: "https://host.example/runs/1/approvals/r1", runUrl: "https://host.example/runs/1" })}`
  const approval = pushApprovalOf(line)
  assert.ok(approval, "an empty summary still parses")
  assert.equal(pushApprovalText(approval), "⏸ Approval requested: Ship it?\n  Run: https://host.example/runs/1\n")
  // A host that knows its dashboard page: that one link, and nothing else to read.
  const detailsUrl = "https://dash.cloudflare.com/?to=/:account/workers/workflows/my-host/instance/1"
  assert.equal(pushApprovalText({ ...approval, detailsUrl }), `⏸ Approval requested: Ship it?\n  View on Cloudflare: ${detailsUrl}\n`)
})

test("the command that answers a run is safe to copy into a shell, whatever a branch is called", () => {
  const commit = "7b3e19d".padEnd(40, "0")
  assert.equal(CIInternal.answerCommand("approve", { commit, code: "3fa92c" }), "ci approve 7b3e19d.3fa92c")
  assert.equal(CIInternal.answerCommand("reject", { commit, code: "3fa92c", branch: "feat/x" }), "ci reject 7b3e19d.3fa92c --branch feat/x")
  for (const text of ["x; rm -rf .", "$(id)", "`id`", "it's $HOME", "a\"b", "--to"]) {
    const command = CIInternal.answerCommand("approve", { commit, code: "3fa92c", branch: text })
    assert.deepEqual(spawnSync("bash", ["-c", `ci() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8" }).stdout.split("\n"), ["approve", "7b3e19d.3fa92c", "--branch", text, ""])
  }
})

test("a run's questions: open until answered, and open again after something that was no answer", () => {
  const ask = (step: string, title: string) => ({ type: "step_completed", stepName: `approval:request:${step}:${step}-1`, timestamp: 1, output: { approval: { requestId: `ci:${step}:${step}`, stepId: step, title } } })
  const wait = (type: string, step: string, timestamp: number, again = "") => ({ type: `wait_${type}`, stepName: `approval:${step}:${step}${again}-1`, timestamp })
  const open = (events: Parameters<typeof CIInternal.runQuestions>[0]) => CIInternal.runQuestions(events).map(({ stepId, answeredAt }) => [stepId, answeredAt])
  const both = [ask("deploy", "Ship it?"), wait("started", "deploy", 2), ask("announce", "Tell them?"), wait("started", "announce", 2)]
  assert.deepEqual(open(both), [["deploy", undefined], ["announce", undefined]])
  assert.deepEqual(open([...both, wait("completed", "deploy", 3)]), [["deploy", 3], ["announce", undefined]])
  assert.deepEqual(open([...both, wait("completed", "deploy", 3), wait("started", "deploy", 4, " (wait 2)")]), [["deploy", undefined], ["announce", undefined]])
})

test("an answered approval says so in the run's output: approved, or rejected without a failure footer", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-approval-line-"))
  try {
    writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
      export default CI.workflow("ship", function* () {
        const approval = yield* CI.Approval
        yield* approval.request({ title: "Ship it?" })
      })`)
    // --force: the approval answered first would otherwise replay ("⚡ previously approved").
    const run = (answer: Record<string, string>) => spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text", "--force"],
      { cwd: root, encoding: "utf8", timeout: 30000, env: { ...process.env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", ...answer } })
    // Which variable answered it: the approval's own, or EFFECT_CI_APPROVAL for every request.
    const approved = run({ EFFECT_CI_APPROVAL_SHIP_IT: "approved" }).stdout.split("\n")
    assert.ok(approved.includes("✓ Ship it?  approved via EFFECT_CI_APPROVAL_SHIP_IT"), approved.join("\n"))
    const rejected = run({ EFFECT_CI_APPROVAL: "rejected" }).stdout.split("\n")
    assert.ok(rejected.includes("× Ship it?  rejected via EFFECT_CI_APPROVAL"), rejected.join("\n"))
    assert.ok(rejected.some(line => /^× Ship it\? rejected in \d/.test(line)), rejected.join("\n"))
    assert.ok(!rejected.some(line => /^× ship approval/.test(line)), rejected.join("\n"))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
