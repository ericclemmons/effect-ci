import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { formatPlanDot, formatPlanMermaid, planGraph } from "./plan.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const repository = fileURLToPath(new URL("../../../", import.meta.url))
const example = fileURLToPath(new URL("../../../examples/exported-actions/", import.meta.url))
const zeroConfig = fileURLToPath(new URL("../../../examples/zero-config/", import.meta.url))

const run = (args: ReadonlyArray<string>, cwd: string = repository) =>
  spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: "utf8",
  })

test("plan points to inline step definitions, even on a branch that did not run", () => {
  // Outside the checkout, which other tests read meanwhile; its packages are this one's.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-plan-")))
  try {
    symlinkSync(join(repository, "packages/cli/node_modules"), join(root, "node_modules"), "dir")
    writeFileSync(join(root, "ci.ts"), `import * as C from "@effect-ci/ci"
import { workflow as define, step as task } from "@effect-ci/ci"
export const test = C.step("test", function* () {})
export default define("ci", function* () {
  const fake = (C: { step(): void }) => C.step()
  yield* test
  if (false) {
    yield* task("build", function* () {})
    yield* C.step("publish", function* () {})
  }
})`)
    const plan = run(["plan", "--workflow", "ci.ts", "--format=json"], root)
    assert.equal(plan.status, 0, plan.stderr)
    assert.deepEqual(JSON.parse(plan.stdout).plan.nodes.map((node: CI.PlanNode) => node.id), ["test"])
    assert.match(plan.stderr, /ci.ts:8:.*CI.step/)
    assert.match(plan.stderr, /ci.ts:9:.*CI.step/)
    assert.equal(plan.stderr.trim().split("\n").length, 2)
    const execution = run(["run", "--workflow", "ci.ts", "--format=json"], root)
    assert.equal(execution.status, 0, execution.stderr)
    assert.equal(execution.stderr, "")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("bare effect-ci shows help, Mermaid usage and project targets just like --help", () => {
  const bare = run([], example)
  const explicit = run(["--help"], example)
  assert.equal(bare.status, 0, bare.stderr)
  assert.equal(bare.stdout, explicit.stdout)
  assert.match(bare.stdout, /ci run\s+Execute the whole default workflow/)
  assert.match(bare.stdout, /ci plan --format=mermaid/)
  assert.match(bare.stdout, /Run commands:\n  ci run  \(whole workflow\)\n  ci run check/)
  assert.doesNotMatch(bare.stdout, /CI execution summary/)
})

test("run without a target still executes the default workflow", () => {
  // --force: an earlier run in this checkout may have recorded the step, which would replay it.
  const result = run(["run", "--force", "--format=json"], example)
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.ok, true)
  assert.equal(output.workflow, "effect-ci-exported-actions-fixture")
  assert.ok(output.plan.nodes.some((node: { id: string }) => node.id === "check"))
  // A run lists each command it ran once, as its plan does.
  const commands = (plan: { nodes: Array<{ id: string; commands: Array<{ command: string }> }> }) =>
    plan.nodes.map((node) => [node.id, node.commands.map((entry) => entry.command)])
  assert.deepEqual(commands(output.plan), commands(JSON.parse(run(["plan", "--format=json"], example).stdout).plan))
})

test("explicit agent mode prints JSON while explicit format takes precedence", () => {
  const agent = run(["run", "--agent"], example)
  assert.equal(agent.status, 0, agent.stderr)
  assert.equal(JSON.parse(agent.stdout).ok, true)
  assert.doesNotMatch(agent.stdout, /CI execution summary/)
  const human = run(["list", "--agent", "--format=text"], example)
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /^Workflow: effect-ci-exported-actions-fixture/m)
})

test("semantic usage errors honor explicit JSON in an ordinary non-agent environment", () => {
  for (const cwd of [example, zeroConfig]) {
    for (const args of [["list", "check"], ["run", ...Array(33).fill("check")]]) {
      const result = spawnSync(process.execPath, [bin, ...args, "--format=json"], {
        cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "" },
      })
      assert.equal(result.status, 2)
      assert.equal(result.stderr, "")
      const output = JSON.parse(result.stdout)
      assert.equal(output.ok, false)
      assert.equal(output.error.code, "CI_USAGE_ERROR")
    }
  }
})

test("human defaults to text and direct-agent environment detection defaults to JSON without format flags", () => {
  const humanEnvironment = { PATH: process.env.PATH ?? "" }
  const human = spawnSync(process.execPath, [bin, "list"], {
    cwd: example, encoding: "utf8", env: humanEnvironment,
  })
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /^Workflow: effect-ci-exported-actions-fixture/m)
  for (const signal of [{ AI_AGENT: "demo" }, { CODEX_THREAD_ID: "local-heuristic-test" }, { CLAUDECODE: "1" }]) {
    const agent = spawnSync(process.execPath, [bin, "list"], {
      cwd: example, encoding: "utf8", env: { ...humanEnvironment, ...signal },
    })
    assert.equal(agent.status, 0, agent.stderr)
    assert.equal(JSON.parse(agent.stdout).workflow, "effect-ci-exported-actions-fixture")
    assert.deepEqual(JSON.parse(agent.stdout).commands, ["ci run", "ci run check"])
  }
})

test("discovers workflow.ts and actions.ts from the current project", () => {
  const result = run(["list", "--format=json"], example)

  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout) as {
    readonly targets: ReadonlyArray<string>
    readonly workflow: string
  }
  assert.equal(output.workflow, "effect-ci-exported-actions-fixture")
  assert.deepEqual(output.targets, ["check"])
})

test("accepts an explicit workflow path and plans one sibling action", () => {
  const result = run([
    "plan",
    "examples/exported-actions/.agents/ci.ts",
    "check",
    "--format=json",
  ])

  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout) as {
    readonly target: string
    readonly plan: { readonly nodes: ReadonlyArray<{ readonly id: string }> }
  }
  assert.equal(output.target, "check")
  assert.equal(output.plan.nodes.at(-1)?.id, "check")
})

test("rejects an action that the workflow does not export", () => {
  const result = run(["run", "checkout", "--format=json"], example)

  assert.equal(result.status, 2, result.stderr)
  const output = JSON.parse(result.stdout) as {
    readonly error: {
      readonly code: string
      readonly details: { readonly available: ReadonlyArray<string> }
    }
  }
  assert.equal(output.error.code, "CI_UNKNOWN_TARGET")
  assert.deepEqual(output.error.details.available, ["check"])
})

test("renders the planned action graph as Mermaid and DOT", async () => {
  const result = run(["plan", "--format=mermaid"], example)

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^flowchart LR/m)
  assert.match(result.stdout, /step_checkout --> step_check/)

  const dot = run(["plan", "--format=dot"], example)
  assert.equal(dot.status, 0, dot.stderr)
  assert.match(dot.stdout, /^digraph "effect-ci-exported-actions-fixture" \{/)
  assert.match(dot.stdout, /label="checkout"/)
  assert.match(dot.stdout, /label="check"/)
  const [, checkoutId] = dot.stdout.match(/"(\d+)" \[label="checkout"\]/) ?? []
  const [, checkId] = dot.stdout.match(/"(\d+)" \[label="check"\]/) ?? []
  assert.ok(dot.stdout.includes(`"${checkoutId}" -> "${checkId}" [label="dependency"]`))

  for (const [recipe, edgeKind, label] of [
    ["optional-checks", "dependency", /format \(optional\)/],
    ["rollback-compensation", "rollback", /-\. rollback \.->/],
    ["conditional-deploy", "dependency", /deploy \(conditional\)/],
  ] as const) {
    const cwd = fileURLToPath(new URL(`../../../examples/${recipe}/`, import.meta.url))
    const mermaid = run(["plan", "--format=mermaid"], cwd)
    assert.equal(mermaid.status, 0, mermaid.stderr)
    assert.match(mermaid.stdout, label)
    const dot = run(["plan", "--format=dot"], cwd)
    assert.equal(dot.status, 0, dot.stderr)
    assert.ok(dot.stdout.includes(`label="${edgeKind}"`))
  }

  // `if (event.branch === "main")` in plain JavaScript: the plan follows the event it is given.
  const conditional = fileURLToPath(new URL("../../../examples/conditional-deploy/", import.meta.url))
  const planFor = (EFFECT_CI_EVENT: string, GITHUB_REF: string) => spawnSync(process.execPath,
    [bin, "--workflow", ".agents/ci/if-event.ts", "plan", "--format=text"],
    { cwd: conditional, encoding: "utf8", env: { ...process.env, EFFECT_CI_EVENT, GITHUB_REF } })
  const onMain = planFor("push", "refs/heads/main")
  assert.equal(onMain.status, 0, onMain.stderr)
  assert.match(onMain.stdout, /○ deploy depends on checkout after test/)
  const onPullRequest = planFor("pull_request", "refs/pull/1/merge")
  assert.equal(onPullRequest.status, 0, onPullRequest.stderr)
  assert.doesNotMatch(onPullRequest.stdout, /○ deploy/)

  const advisory = CI.step<void>("a-b", () => Effect.void)
  // A sequential yield follows the one before it.
  const required = CI.step<void>("a_b", () => Effect.void)
  const ordering = await CI.runPromise(CI.workflow("ordering", function* () {
    yield* CI.optional(advisory)
    yield* required
  }), { mode: "plan", output: "silent" })
  const mermaid = formatPlanMermaid(ordering.plan)
  assert.match(mermaid, /step_a_b\["a-b \(optional\)"\]/)
  assert.match(mermaid, /step_a_b_1\["a_b"\]/)
  assert.match(mermaid, /step_a_b -\.-> step_a_b_1/)
  assert.match(formatPlanDot(ordering.plan), /label="after"/)

  // An approval is its own node: the prerequisites point at the question, and only "approved" continues.
  const build = CI.step<void>("build", () => Effect.void)
  const deploy = CI.step<void>("deploy", function* () {
    yield* build
    const approval = yield* CI.Approval
    yield* approval.request({ title: "Ship it?", summary: "Build passed." })
  })
  const approved = await CI.runPromise(CI.workflow("approved", function* () {
    yield* deploy
  }), { mode: "plan", output: "silent" })
  const approvedMermaid = formatPlanMermaid(approved.plan)
  assert.match(approvedMermaid, /approval_deploy\{"Ship it\?"\}/)
  assert.match(approvedMermaid, /step_build --> approval_deploy/)
  assert.match(approvedMermaid, /approval_deploy -- approved --> step_deploy/)
  assert.match(formatPlanDot(approved.plan), /label="approved"/)
  assert.deepEqual(planGraph(approved.plan).edges, [
    { from: "build", to: "deploy approval", kind: "dependency" },
    { from: "deploy approval", to: "deploy", kind: "approved" },
  ])
  assert.match(CIInternal.formatPlan(approved.plan), /⏸ Ship it\? depends on build\n○ deploy if approved/)
})

test("an empty ci.ts infers conventional package scripts", () => {
  const listed = run(["list", "--format=json"], zeroConfig)

  assert.equal(listed.status, 0, listed.stderr)
  const output = JSON.parse(listed.stdout) as {
    readonly targets: ReadonlyArray<string>
    readonly workflow: string
  }
  assert.equal(output.workflow, "effect-ci-zero-config-fixture")
  assert.deepEqual(output.targets, ["build", "format", "lint", "test"])

  const planned = run(["plan", "--format=mermaid"], zeroConfig)
  assert.equal(planned.status, 0, planned.stderr)
  assert.match(planned.stdout, /step_checkout --> step_install/)
  // Package scripts are independent goals: each waits only for install.
  for (const script of ["build", "format", "lint", "test"]) {
    assert.match(planned.stdout, new RegExp(`step_install --> step_${script}\\n`))
  }
})

test("--version and version print the effect-ci package version as text or JSON", () => {
  const { version } = JSON.parse(readFileSync(new URL("../../effect-ci/package.json", import.meta.url), "utf8"))
  const env = { PATH: process.env.PATH ?? "" }
  for (const command of ["--version", "version"]) {
    const text = spawnSync(process.execPath, [bin, command], { cwd: example, encoding: "utf8", env })
    assert.equal(text.status, 0, text.stderr)
    assert.equal(text.stdout, `${version}\n`)
    for (const flag of ["--format=json", "--agent"]) {
      const json = spawnSync(process.execPath, [bin, command, flag], { cwd: example, encoding: "utf8", env })
      assert.equal(json.status, 0, json.stderr)
      assert.deepEqual(JSON.parse(json.stdout), { schemaVersion: 1, ok: true, command: "version", version })
    }
  }
  const agent = spawnSync(process.execPath, [bin, "--version"], { cwd: example, encoding: "utf8", env: { ...env, AI_AGENT: "codex" } })
  assert.equal(JSON.parse(agent.stdout).version, version)
  const usage = spawnSync(process.execPath, [bin, "--version", "--bogus", "--format=json"], { cwd: example, encoding: "utf8", env })
  assert.equal(usage.status, 2)
  assert.equal(JSON.parse(usage.stdout).error.code, "CI_USAGE_ERROR")
})
