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
import { sizeLost, splitPlan, type NextChecks } from "../../../apps/effect-ci/src/standalone-program.ts"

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
import * as fs from "node:fs"
const big = Effect.provide(CI.container({ memory: "8 GiB" })), small = Effect.provide(CI.container({ memory: "2 GiB" }))
const say = (what) => Effect.flatMap(CI.workspace, (workspace) => workspace.exec("echo said-" + what))
const a = CI.step("a", () => say("a")), b = CI.step("b", () => say("b")), undo = CI.step("undo", () => say("undo"))
const push = CI.Condition.event("Push")
${code}`)
  return (args: ReadonlyArray<string>, event = "push", host = true, mib?: number, undo = false) => {
    rmSync(join(root, "made"), { force: true })
    const { stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, CI: "true", NODE_NO_WARNINGS: "1", EFFECT_CI_NO_LOCAL: "1",
      EFFECT_CI_EVENT: event, GITHUB_REF: "refs/heads/main", ...(host ? { EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_FAILED_CHECKS: "[]" } : {}), ...(mib ? { [CIInternal.containerMemoryName]: `${mib}` } : {}), ...(undo ? { [CIInternal.undoVariable]: "1" } : {}) } as unknown as NodeJS.ProcessEnv })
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
  "what undoes it, in its own code: they share a Container": [`const back = CI.step("back", () => say("back").pipe(big))\n${onPush("CI.all([a.pipe(CI.rollback(back)), b])")}`, { a: "8 GiB", b: undefined }],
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

/** Each check as the host runs it, in a Container of the size the plan gave it. */
const hosted = (ci: ReturnType<typeof project>) => checksOf(ci).map(({ stepId, needs, container }) =>
  ci(["run", `--step=${stepId}`, ...(needs ?? []).map((id) => `--needs=${id}`), "--loaded", "--force", "--format=text"], "push", true, container ? CIInternal.memoryMib(container.memory) : 4096)).join("\n")

test("a size the plan can't see stops the step, whose Container has started", (t) => {
  for (const then of ['yield* a.pipe(big); yield* say("c")', 'yield* say("heavy").pipe(big)']) {
    const text = hosted(project(t, `const c = CI.step("c", function* () { yield* (yield* CI.workspace).exec("touch made"); if (fs.existsSync("made")) { ${then} } })\n${onPush("CI.all([c, b])")}`))
    assert.match(text, /Step [ac] asks for 8 GiB, but its Container started with 4 GiB: .*Put CI\.container around the step the workflow asks for/)
    assert.doesNotMatch(text, /said-(a|c|heavy)$/m)
    assert.match(text, /said-b/)
  }
})

test("a size the plan has never stops a check", (t) => {
  for (const code of [...Object.values(cases).map(([code]) => code),
    // Each is asked for in another check too: one that waits for it, uses it, or undoes it.
    onPush("Effect.gen(function* () { yield* a.pipe(big); yield* b })"),
    `const c = CI.step("c", () => Effect.gen(function* () { yield* a; yield* say("c-" + (yield* Stage)) }))\nimport * as Context from "effect/Context"\nconst Stage = Context.Reference("Stage", { defaultValue: () => "x" })\n${onPush('Effect.gen(function* () { yield* a.pipe(big); yield* c.pipe(Effect.provideService(Stage, "y")) })')}`,
    `const back = CI.step("back", () => say("back").pipe(big)), late = CI.step("late", () => Effect.flatMap(CI.workspace, (w) => w.exec("exit 1")))\n${onPush("Effect.gen(function* () { yield* a.pipe(CI.rollback(back)); yield* late })")}`, onPush("CI.all([a.pipe(CI.optional), CI.always(b.pipe(big))])")]) {
    const text = hosted(project(t, code))
    assert.doesNotMatch(text, /asks for|started without/, code)
    assert.match(text, /said-/)
  }
})

test("too little memory never keeps a step from being undone", (t) => {
  const ci = project(t, `const back = CI.step("back", function* () { yield* (yield* CI.workspace).exec("touch made"); if (fs.existsSync("made")) yield* say("back").pipe(big) })
const dep = CI.step("dep", function* () { yield* a.pipe(CI.rollback(back)); yield* (yield* CI.workspace).exec("exit 1") })
${onPush("CI.all([dep, b])")}`)
  // After a no to a question, the host runs the undo by itself.
  assert.match(ci(["run", "--step=back", "--force", "--format=text"], "push", true, 4096, true), /│ said-back/)
  assert.match(hosted(ci), /said-back[^]*Step .* asks for 8 GiB and undoes what failed in a Container with 4 GiB|Step .* asks for 8 GiB and undoes what failed in a Container with 4 GiB[^]*said-back/)
})

test("a workflow that runs whole, in one Container: nothing runs, and it says why", (t) => {
  const planned = (code: string) => ({ plan: JSON.parse(project(t, code)(["plan", "--format=json"])) as unknown })
  const whole = planned(onPush('CI.always(a.pipe(Effect.andThen(say("extra")), big))'))
  assert.equal(splitPlan(whole) !== undefined && "checks" in splitPlan(whole)!, false)
  assert.match(sizeLost(whole)!.message, /step a asks for 8 GiB, but .* one Container with 4 GiB/)
  assert.equal(sizeLost(whole, undefined, 12288), undefined)
  assert.equal(sizeLost(planned(onPush('CI.always(a.pipe(Effect.andThen(say("extra")), small))'))), undefined)
  // A step this event skips runs nowhere, nor does what undoes it, or what only it uses.
  const event = CIInternal.eventFromName("push", { provider: "cloudflare", ref: "refs/heads/main" })!
  const extra = 'CI.always(b.pipe(Effect.andThen(say("extra"))))', uses = 'const c = CI.step("c", function* () { yield* a.pipe(big); yield* say("c") }), back = CI.step("back", () => say("back").pipe(big))\n'
  for (const step of ["a.pipe(big)", "c", "b.pipe(CI.rollback(back))"]) for (const [when, stops] of [["MergeQueue", false], ["Push", true]] as const) {
    const plan = planned(`${uses}const made = CI.step("made", () => say("made"))\n${onPush(`${extra}.pipe(Effect.andThen(CI.when(${step.replace("b.", "made.")}, CI.Condition.event("${when}"))))`)}`)
    assert.equal("checks" in splitPlan(plan, event)!, false, step)
    assert.equal(sizeLost(plan, event) !== undefined, stops, `${step} ${when} ${sizeLost(plan, event)?.message}`)
  }
})
