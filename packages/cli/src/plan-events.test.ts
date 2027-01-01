// `ci plan` answers "what runs when?": without an event it shows one plan for each of the workflow's handlers.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ci = new URL("../../ci/src/index.ts", import.meta.url).href

/** `ci plan` of a project whose lint, test, build and deploy only print their names: its steps by heading, as text and as JSON. */
const project = (t: test.TestContext, workflow: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-plan-events-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), '{"name":"events","private":true,"type":"module"}')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const lint = CI.step("lint", function* () {}), test = CI.step("test", function* () {}), build = CI.step("build", function* () {})
const deploy = CI.step("deploy", function* () { yield* build })
const checks = CI.all([lint, test, build])
export default ${workflow}\n`)
  return (args: ReadonlyArray<string> = [], more: Readonly<Record<string, string>> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "plan", ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, ...more } as unknown as NodeJS.ProcessEnv })
    return { status, stdout, stderr }
  }
}
const steps = (text: string) => text.trim().split("\n\n").slice(1).join("\n").split("\n")

test("each handler has its plan, and Push one for main and one for another branch", t => {
  const plan = project(t, `CI.on({ MergeQueue: checks, Push: ({ branch }) => branch === "main" ? deploy : checks })`), { status, stdout } = plan(["--format=text"])
  assert.equal(status, 0)
  assert.deepEqual(steps(stdout), ["▸ Merge queue", "○ build", "○ lint", "○ test", "▸ Push to main", "○ build", "○ deploy depends on build", "▸ Push to another branch", "  same as Merge queue"])
  const json = JSON.parse(plan(["--format=json"]).stdout) as { readonly ok: boolean; readonly plans: ReadonlyArray<{ readonly title: string; readonly event: string; readonly sameAs?: string; readonly plan?: { readonly nodes: ReadonlyArray<{ readonly id: string }> }; readonly graph?: { readonly edges: ReadonlyArray<unknown> } }> }
  assert.equal(json.ok, true)
  assert.deepEqual(json.plans.map(({ title, event, sameAs, plan }) => [title, event, sameAs ?? plan!.nodes.map(({ id }) => id)]),
    [["Merge queue", "MergeQueue", ["build", "lint", "test"]], ["Push to main", "Push", ["build", "deploy"]], ["Push to another branch", "Push", "Merge queue"]])
  assert.equal(json.plans[1]!.graph!.edges.length, 1)
})

test("two pushes with one plan are one", t => {
  assert.deepEqual(steps(project(t, `CI.on(["Push", "PullRequest"], checks)`)(["--format=text"]).stdout), ["▸ Push", "○ build", "○ lint", "○ test", "▸ Pull request", "  same as Push"])
})

test("plans that differ only in how a step runs aren't the same", t => {
  assert.deepEqual(steps(project(t, `CI.on({ Push: lint, MergeQueue: CI.always(lint) })`)(["--format=text"]).stdout), ["▸ Push", "○ lint", "▸ Merge queue", "○ lint", "  always runs"])
})

test("a step CI.when skips isn't in that event's plan", t => {
  assert.deepEqual(steps(project(t, `CI.on({ Push: deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main"))) })`)(["--format=text"]).stdout),
    ["▸ Push to main", "○ build", "○ deploy depends on build", "  if: ref in [refs/heads/main]", "▸ Push to another branch", "  nothing to run"])
})

test("a handler that fails says so under its heading, and the others still show; one that needs a real event is no failure", t => {
  const webhook = `Webhook: ({ body }) => { if (!(body as { id?: string }).id) throw Error("no id"); return lint }`
  const fine = project(t, `CI.on({ ${webhook}, Push: lint })`)(["--format=text"])
  assert.deepEqual([fine.status, steps(fine.stdout)], [0, ["▸ Webhook", "  needs a real event: no id", "▸ Push", "○ lint"]])
  const plan = project(t, `CI.on({ Push: ({ branch }) => { if (branch !== "main") throw Error("no such branch"); return lint }, MergeQueue: test })`), broken = plan(["--format=text"])
  assert.deepEqual([broken.status, steps(broken.stdout)], [1, ["▸ Push to main", "○ lint", "▸ Push to another branch", "  Error [CI_WORKFLOW_FAILED]: no such branch", "▸ Merge queue", "○ test"]])
  const never = project(t, `CI.on(["Push", "MergeQueue"], () => { throw Error("never plans") })`)(["--format=text"])
  assert.deepEqual([never.status, never.stdout, never.stderr], [1, "", "Error [CI_WORKFLOW_FAILED]: never plans\neffect-ci in the way, not your code? Tell us: ci feedback\n"], "an error of every event is said once")
  const json = plan(["--format=json"])
  assert.equal(json.status, 1)
  assert.equal(JSON.parse(json.stdout).ok, false)
})

test("told of an event, or with no CI.on, it shows one plan as before", t => {
  const events = project(t, `CI.on({ MergeQueue: checks, Push: ({ branch }) => branch === "main" ? deploy : checks })`)
  assert.deepEqual(steps(events(["--format=text"], { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" }).stdout), ["○ build", "○ deploy depends on build"])
  assert.equal(JSON.parse(events(["--format=json"], { EFFECT_CI_EVENT: "merge_group" }).stdout).plan.nodes.length, 3)
  const drawn = events(["--format=mermaid"])
  assert.match(drawn.stdout, /^flowchart LR\n(?!.*flowchart)/s, "one graph, which a renderer can read")
  assert.match(drawn.stderr, /a push to your branch/)
  assert.deepEqual(steps(project(t, `CI.workflow("whole", function* () { yield* deploy })`)(["--format=text"]).stdout), ["○ build", "○ deploy depends on build"])
})
