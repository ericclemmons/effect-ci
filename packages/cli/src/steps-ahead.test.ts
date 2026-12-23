import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as CI from "@effect-ci/ci"
import type { StepsAhead } from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"
import { stepsAhead } from "./steps-ahead.ts"

const here = fileURLToPath(new URL(".", import.meta.url))
const examples = fileURLToPath(new URL("../../../examples", import.meta.url))
const push = (ref = "refs/heads/main") => CI.Event.Push({ ref, branch: ref.slice("refs/heads/".length), sha: "a".repeat(40), raw: { provider: "local" } })
const project = (files: Readonly<Record<string, string>>, above = tmpdir()) => {
  const root = mkdtempSync(join(above, ".steps-ahead-"))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), "{\"name\":\"shop\",\"type\":\"module\"}")
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ".agents", name), text)
  return root
}
const shown = (known: StepsAhead | undefined) => known && [...known.steps.map(line => "question" in line ? line.question : line.skipped ? `(${line.step})` : line.step), ...known.more ? ["…"] : []].join(", ")
const of = (body: string, ref?: string, extra: Readonly<Record<string, string>> = {}) => {
  const root = project({ "ci.ts": `import * as CI from "@effect-ci/ci"\nimport * as Effect from "effect/Effect"\n${body}`, ...extra })
  try { return shown(stepsAhead(join(root, ".agents/ci.ts"), [])(push(ref))) } finally { rmSync(root, { recursive: true, force: true }) }
}

// A message must never make a step's code run: not before its checks, and not twice.
test("a notifier learns the steps to come and runs none of their code", () => {
  const root = project({ "ci.ts": `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { appendFileSync } from "node:fs"
const say = (what) => appendFileSync(process.env.SAID, what + "\\n")
const test = CI.step("test", function* () {
  say("test")
  yield* (yield* (yield* CI.Source).checkout()).exec(process.env.TEST)
})
const deploy = CI.step("deploy", function* () {
  yield* test
  // Stands in for a request.
  yield* Effect.promise(async () => say("call"))
})
const workflow = CI.workflow("ci", function* () {
  say("workflow")
  yield* deploy
})
export const quiet = workflow
export default workflow.pipe(CI.provide(CI.notifier("seen", event => { if (event._tag === "Started") say("steps " + JSON.stringify(event.steps)) })))
` }, here) // Below this folder, so its `@effect-ci/ci` is this one.
  const said = join(root, "said")
  const run = (command: string, notifier: boolean) => {
    rmSync(said, { force: true })
    const { status, stderr } = spawnSync(process.execPath, [join(here, "effect-ci.ts"), "run", "--force", "--format=text", ...notifier ? [] : ["quiet"]],
      { cwd: root, encoding: "utf8", env: { ...localRunEnv(), AI_AGENT: "", CI: "", SAID: said, TEST: command } })
    assert.equal(status === 0, command === "true", stderr)
    assert.ok(existsSync(said), stderr)
    return readFileSync(said, "utf8").trim().split("\n")
  }
  const steps = 'steps [{"step":"test"},{"step":"deploy"}]'
  try {
    assert.deepEqual(run("false", false), ["workflow", "test"])
    assert.deepEqual(run("false", true), [steps, "workflow", "test"])
    assert.deepEqual(run("true", false), ["workflow", "test", "call"])
    assert.deepEqual(run("true", true), [steps, "workflow", "test", "call"])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("only what surely comes is listed, and … says when there may be more", () => {
  const steps = `const step = CI.step
export const lint = CI.step("lint", Effect.void), test = CI.step("test", Effect.void)
const deploy = CI.step("deploy", function* () { yield* test; yield* CI.approval({ title: "Ship it?" }) })
`
  const push = (body: string, ref?: string) => of(`${steps}export default CI.on({ Push: function* (event) { ${body} } })`, ref)
  assert.equal(push("yield* CI.all([lint, test]); yield* deploy"), "lint, test, Ship it?, deploy")
  // The event decides.
  assert.equal(push("yield* lint; if (event.branch === 'main') yield* deploy"), "lint, test, Ship it?, deploy")
  assert.equal(push("yield* lint; if (event.branch === 'main') yield* deploy", "refs/heads/x"), "lint")
  assert.equal(push("yield* lint; if (event.branch !== 'main') return; yield* deploy", "refs/heads/x"), "lint")
  assert.equal(push("yield* deploy.pipe(CI.when(CI.Condition.ref('refs/heads/main')))", "refs/heads/x"), "(deploy)")
  // Only the run can decide.
  assert.equal(push("yield* lint; if (yield* changed) yield* deploy"), "lint, …")
  assert.equal(push("yield* lint; if (process.env.FAST) return; yield* test"), "lint, …")
  assert.equal(push("yield* lint; for (const n of [1, 2]) yield* CI.step(`shard ${n}`, Effect.void)"), "lint, …")
  assert.equal(push("yield* lint; yield* Effect.gen(function* () { yield* deploy })"), "lint, …")
  assert.equal(push("yield* CI.step('a', function* () { yield* (yield* lint).exec('ls') })"), "lint, a")
  assert.equal(push("yield* lint; yield* Effect.forEach([deploy], one => one)"), "lint, …")
  assert.equal(push("const files = (yield* (yield* CI.Source).checkout()); yield* files.exec('ls'); yield* lint"), "lint, …")
  // From another file of the project, by every kind of import.
  assert.equal(of(`import * as actions from "./actions.ts"\nimport { pack as packed } from "./actions.ts"\nimport unknown from "elsewhere"
export default CI.workflow("ci", function* ({ event }) { yield* actions.lint; yield* packed; if (event._tag === "Push") yield* unknown })`, undefined,
  { "actions.ts": `import { step } from "@effect-ci/ci"\nexport const lint = step("lint", function* () {})\nconst made = step("pack", function* () { yield* lint })\nexport { made as pack }` }), "lint, pack, …")
  assert.equal(of("export default ("), undefined)
})

test("what the examples' text says is what their plans say", async () => {
  let whole = 0
  for (const path of globSync("*/.agents/ci.ts", { cwd: examples })) {
    const { default: workflow } = await import(join(examples, path)) as { readonly default?: CI.Workflow<unknown> }
    if (!workflow) continue
    const root = join(examples, path, "../..")
    for (const ref of ["refs/heads/main", "refs/heads/x"]) {
      const plan: CI.WorkflowPlan | undefined = await Effect.runPromise(CI.run(workflow, { mode: "plan", output: "silent", event: push(ref), source: { checkout: Effect.sync(() => CI.Workspace.local(root)) } }))
        .then(ran => ran.plan, () => undefined)
      const known = stepsAhead(join(examples, path), [])(push(ref))
      if (!plan || !known) continue
      const listed = known.steps.flatMap(line => "step" in line && !line.skipped ? [line.step] : [])
      const planned: ReadonlyArray<string> = plan.nodes.map(node => node.id)
      assert.deepEqual(listed.filter(step => !planned.includes(step)), [], `${path} on ${ref} lists what the plan doesn't have`)
      if (known.more || known.steps.some(line => "skipped" in line)) continue
      whole++
      assert.deepEqual(plan.nodes.filter(node => node.kind !== "approval" && !node.rollbackFor && !node.condition && !listed.includes(node.id)).map(node => node.id), [], `${path} on ${ref} is said to be whole`)
    }
  }
  assert.ok(whole > 30, `only ${whole} are whole`)
})
