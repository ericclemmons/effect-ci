// `Effect.provide(CI.container(…))`: the size reaches the host's plan of checks from wherever ci.ts provides it, and
// changes nothing else in it. What can't count stops with a sentence.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { type TestContext } from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import { splitPlan, type NextChecks } from "../../../apps/effect-ci/src/standalone-program.ts"

const cli = fileURLToPath(new URL("./hosted.ts", import.meta.url))
const folder = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-size-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  return root
}
const project = (t: TestContext, code: string, root = folder(t)) => {
  writeFileSync(join(root, "package.json"), '{"name":"size","private":true,"type":"module"}')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "effect-ci"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
const big = Effect.provide(CI.container({ memory: "8 GiB" })), small = Effect.provide(CI.container({ memory: "2 GiB" }))
const say = (what) => Effect.flatMap(CI.workspace, (workspace) => workspace.exec("echo said-" + what))
const a = CI.step("a", () => say("a")), b = CI.step("b", () => say("b")), undo = CI.step("undo", () => say("undo"))
const push = CI.Condition.event("Push")
${code}`)
  return (args: ReadonlyArray<string>, event = "push", host = true) => {
    const { stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, CI: "true", NODE_NO_WARNINGS: "1", EFFECT_CI_NO_LOCAL: "1",
      EFFECT_CI_EVENT: event, GITHUB_REF: "refs/heads/main", ...(host ? { EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_FAILED_CHECKS: "[]" } : {}) } as unknown as NodeJS.ProcessEnv })
    return stdout + stderr
  }
}
const checksOf = (ci: ReturnType<typeof project>, event = "push") => {
  const text = ci(["plan", "--format=json"], event), split = splitPlan({ plan: JSON.parse(text) as unknown }, CIInternal.eventFromName(event, { provider: "cloudflare", ref: "refs/heads/main" }))
  assert.ok(split && "checks" in split, text)
  return (split as NextChecks).checks
}
const sizes = (ci: ReturnType<typeof project>, event?: string) => Object.fromEntries(checksOf(ci, event).map(({ stepId, container }) => [stepId, container?.memory]))
const onPush = (what: string) => `export default CI.on({ Push: () => ${what} })\n`

const cases: Readonly<Record<string, readonly [code: string, sizes: Readonly<Record<string, string | undefined>>]>> = {
  "one step": [onPush("CI.all([a.pipe(big), b])"), { a: "8 GiB", b: undefined }],
  "a group": [onPush("CI.all([a, b]).pipe(big)"), { a: "8 GiB", b: "8 GiB" }],
  "a group, and another inside: the innermost": [onPush("CI.all([a.pipe(small), b]).pipe(big)"), { a: "2 GiB", b: "8 GiB" }],
  "a workflow's code": [onPush("Effect.gen(function* () { yield* a; yield* b }).pipe(big)"), { a: "8 GiB", b: "8 GiB" }],
  "the step's own code": [`const own = (id) => CI.step(id, () => say(id).pipe(big))\nconst c = own("c"), d = own("d")\n${onPush("CI.all([c, d])")}`, { c: "8 GiB", d: "8 GiB" }],
  "a step inside another, which share a Container: the largest": [`const c = CI.step("c", function* () { yield* a.pipe(big); yield* say("c") })\n${onPush("c.pipe(small)")}`, { c: "8 GiB" }],
  "two that ask for one step: no conflict, the largest": [`const c = CI.step("c", function* () { yield* a.pipe(small); yield* say("c") }), d = CI.step("d", function* () { yield* a.pipe(big); yield* say("d") })\n${onPush("CI.all([c, d])")}`, { c: "8 GiB", d: "8 GiB" }],
  "a step that shares one with others: theirs stay as they are": [`const c = CI.step("c", function* () { yield* a; yield* say("c") }), d = CI.step("d", function* () { yield* a; yield* say("d") })\n${onPush("CI.all([c.pipe(big), d])")}`, { c: "8 GiB", d: undefined }],
  "beside another layer": [onPush("a.pipe(Effect.provide(Layer.mergeAll(CI.container({ memory: '8 GiB' }), Layer.empty)))"), { a: "8 GiB" }],
  "more than a host has: the most": [onPush("a.pipe(Effect.provide(CI.container({ memory: '64 GiB' })))"), { a: "12 GiB" }],
}
for (const [name, [code, expected]] of Object.entries(cases)) test(`a size around ${name}`, (t) => { assert.deepEqual(sizes(project(t, code)), expected) })

test("a size for one event only", (t) => {
  const ci = project(t, `export default CI.on({ Push: () => a.pipe(big), MergeQueue: () => a })\n`)
  assert.deepEqual([sizes(ci), sizes(ci, "merge_group")], [{ a: "8 GiB" }, { a: undefined }])
})

test("before or after Effect CI's own wrappers, it is the same check with that size", (t) => {
  // One folder: a check's commands name it.
  const root = folder(t)
  for (const wrap of ["CI.always", "CI.when(push)", "CI.optional", "CI.rollback(undo)", "CI.rollback(undo), CI.always, CI.when(push)"]) {
    const plain = checksOf(project(t, onPush(`a.pipe(${wrap})`), root))
    for (const pipe of [`a.pipe(big, ${wrap})`, `a.pipe(${wrap}, big)`, `a.pipe(big).pipe(${wrap})`])
      assert.deepEqual(checksOf(project(t, onPush(pipe), root)), plain.map((check) => ({ ...check, container: { memory: "8 GiB" } })), pipe)
  }
})

test("an export with a size around it still runs by its name", (t) => {
  const ci = project(t, `export const test = CI.step("test", () => say("test")).pipe(big)\n${onPush("test")}`)
  assert.match(ci(["run", "test", "--format=text"], "push", false), /said-test/)
  assert.deepEqual(sizes(ci), { test: "8 GiB" })
})

test("a size that couldn't count stops the plan", (t) => {
  for (const [code, sentence] of [
    [`const c = CI.step("c", () => say("c"), { memory: "8 GiB" })\n${onPush("c")}`, /CI step c: memory is provided, not an option: \.pipe\(Effect\.provide\(CI\.container\(/],
    ["export default CI.on({ Push: () => a }).pipe(CI.provide(CI.container({ memory: '8 GiB' })))\n", /A Container's size goes around steps/],
    ["export default CI.on({ Push: () => a }).pipe(big)\n", /must default-export a workflow/],
    [onPush("CI.when(Effect.provide(a, CI.container({ memory: '8 GiB' })), push)"), /CI\.when expects a CI action or step/],
    [onPush("a.pipe(Effect.provide(CI.container({ memory: 'lots' })))"), /memory must look like/],
  ] as const) assert.match(project(t, code)(["plan", "--format=json"]), sentence)
})
