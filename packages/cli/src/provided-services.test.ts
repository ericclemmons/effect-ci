// A step gets the services ci.ts provides around it, also where a host runs it by its id: the same ci.ts, run whole and
// as the host's commands (its plan script, then each check it plans).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { type TestContext } from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import { checkCommands, planFailure, planScript, splitPlan, type NextChecks } from "../../../apps/effect-ci/src/standalone-program.ts"

const cli = fileURLToPath(new URL("./hosted.ts", import.meta.url))
const said = (text: string) => [...text.matchAll(/^(?:.*│ )?(said-[\w-]+)$/gm)].map(([, line]) => line!).sort()

const project = (t: TestContext, code: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-provided-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), '{"name":"provided","private":true,"type":"module"}')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "effect-ci"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
const Stage = Context.Reference("Stage", { defaultValue: () => "staging" })
class Name extends Context.Service()("Name") {}
const say = (what) => Effect.flatMap(CI.workspace, (workspace) => workspace.exec("echo said-" + what))
const build = CI.step("build", function* () { yield* say("build-" + (yield* Stage)) })
const deploy = CI.step("deploy", function* () { yield* say("deploy-" + (yield* Stage)) })
const production = Effect.provideService(Stage, "production")
${code}`)
  execFileSync("sh", ["-c", "git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm a"], { cwd: root })
  return (event: string, branch = "main") => {
    const ref = `refs/heads/${branch}`
    const env = { PATH: process.env.PATH!, HOME: tmpdir(), EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_EVENT: event, GITHUB_REF: ref, CI: "true", NODE_NO_WARNINGS: "1" }
    const node = (args: ReadonlyArray<string>, more: object = {}) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...env, ...more } })
      return { status, text: stdout + stderr }
    }
    const host = { EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1" }
    const whole = node([cli, "run", "--force", "--format=text"])
    const { text } = node(["--input-type=module", "-e", planScript], { ...host, R: `${process.execPath} ${cli}`, GOALS: "", FLAGS: "", EFFECT_CI_FAILED_CHECKS: "[]" })
    const planned: unknown = JSON.parse(/\{"plan".*\}/.exec(text)?.[0] ?? "{}")
    if (planFailure(planned) !== undefined) return { whole, plan: text, checks: undefined, hosted: undefined, after: undefined, said: [said(whole.text), undefined] as const }
    const split = splitPlan(planned, CIInternal.eventFromName(event, { provider: "cloudflare", ref }))!
    const checks = "checks" in split ? (split as NextChecks).checks : undefined, { askedCheck } = checkCommands({ root: ".", reports: false, trusted: false })
    const variables = join(root, ".git/variables.json")
    const hosted = checks?.map((check) => {
      const args = /.* run (.*?) --format/s.exec(askedCheck(check).command)![1]!.match(/(?:'[^']*'|[^\s'])+/g)!.map((arg) => arg.replaceAll("'", ""))
      rmSync(variables, { force: true })
      const { status, text } = node([cli, "run", ...args, "--force", "--format=text"], { ...host, EFFECT_CI_HOST_VARIABLES: variables })
      const reads = (() => { try { return JSON.parse(readFileSync(variables, "utf8")) as ReadonlyArray<string> } catch { return [] } })()
      return { check: check.stepId, args, status, text, reads }
    })
    /** What the host runs once `bad` failed. */
    const after = () => node([cli, "run", "--step=deploy", "--force", "--format=text"], { ...host, EFFECT_CI_FAILED_CHECKS: '[{"id":"bad","own":true}]' })
    return { whole, plan: text, checks, hosted, after, said: [said(whole.text), hosted && [...new Set(hosted.flatMap(({ text }) => said(text)))].sort()] as const }
  }
}
/** Both ways say `lines`, and pass. */
const same = (t: TestContext, code: string, lines: ReadonlyArray<string>, event = "push", branch?: string) => {
  const run = project(t, code)(event, branch)
  assert.equal(run.whole.status, 0, run.whole.text)
  assert.ok(run.hosted, "it is split into checks")
  for (const { status, text } of run.hosted) assert.equal(status, 0, text)
  assert.deepEqual(run.said, [lines, lines], run.hosted.map(({ text }) => text).join("\n"))
  return run.hosted
}
const on = (body: string) => `export default CI.on({ Push: ${body}, MergeQueue: ${body} })\n`

const cases: Readonly<Record<string, readonly [code: string, lines: ReadonlyArray<string>]>> = {
  "around a step": [on("() => deploy.pipe(production)"), ["said-deploy-production"]],
  "around an exported step": [`export { deploy }\n${on("() => deploy.pipe(production)")}`, ["said-deploy-production"]],
  "where ci.ts makes the step": [`const live = deploy.pipe(production)\n${on("() => live")}`, ["said-deploy-production"]],
  "around the step and what it needs": [`const all = CI.step("all", function* () { yield* build; yield* say("all-" + (yield* Stage)) })\n${on("() => all.pipe(production)")}`, ["said-all-production", "said-build-production"]],
  "around several steps": [on("() => CI.all([build, deploy]).pipe(production)"), ["said-build-production", "said-deploy-production"]],
  "around the code of a workflow": [on("() => Effect.gen(function* () { yield* build; yield* deploy }).pipe(production)"), ["said-build-production", "said-deploy-production"]],
  "around a workflow": [`const checks = CI.workflow("checks", function* () { yield* build; yield* deploy })\n${on("() => Effect.gen(function* () { yield* checks }).pipe(production)")}`, ["said-build-production", "said-deploy-production"]],
  "to one of two": [on("() => CI.all([build, deploy.pipe(production)])"), ["said-build-staging", "said-deploy-production"]],
  "twice, the inner one counts": [on('() => deploy.pipe(production).pipe(Effect.provideService(Stage, "outer"))'), ["said-deploy-production"]],
  "a layer": [on('() => deploy.pipe(Effect.provide(Layer.succeed(Stage, "layer")))'), ["said-deploy-layer"]],
  "a service with no default": [`const named = CI.step("named", function* () { yield* say("named-" + (yield* Name).name) })\n${on('() => named.pipe(Effect.provideService(Name, { name: "x" }))')}`, ["said-named-x"]],
  "a layer that closes what it opened": [`const open = Layer.effect(Name, Effect.acquireRelease(Effect.sync(() => ({ name: "open" })), (it) => Effect.sync(() => { it.name = "closed" })))
const named = CI.step("named", function* () { yield* say("named-" + (yield* Name).name) })\n${on("() => named.pipe(Effect.provide(open))")}`, ["said-named-open"]],
}
for (const [name, [code, lines]] of Object.entries(cases)) test(`provided ${name}`, { timeout: 120_000 }, (t) => { same(t, code, lines) })

test("provided by the event: each gets its own, and it is an input of the check", { timeout: 120_000 }, (t) => {
  const code = `export default CI.on(["Push", "MergeQueue"], ({ branch }) => deploy.pipe(Effect.provideService(Stage, branch === "main" ? "production" : "preview")))\n`
  const [check] = same(t, code, ["said-deploy-production"])
  assert.ok(check!.reads.includes("GITHUB_REF"), JSON.stringify(check!.reads))
  same(t, code, ["said-deploy-preview"], "push", "feature")
})
test("after a failure the workflow goes on from", { timeout: 120_000 }, (t) => {
  const run = project(t, `const bad = CI.step("bad", function* () { yield* (yield* CI.workspace).exec("exit 1") })\n${on("() => bad.pipe(Effect.catch(() => deploy.pipe(production)))")}`)("push")
  assert.deepEqual(run.said[0], ["said-deploy-production"])
  assert.deepEqual(said(run.after!().text), run.said[0])
})
test("a service that holds an earlier step's folder: refused, with the form that works", { timeout: 120_000 }, (t) => {
  assert.match(project(t, `const made = CI.step("made", function* () { const workspace = yield* CI.workspace; return yield* workspace.exec("echo said-folder > made.txt") })
const reads = CI.step("reads", function* () { yield* (yield* Name).folder.exec("cat made.txt") })
${on("function* () { const folder = yield* made; yield* reads.pipe(Effect.provideService(Name, { folder })) }")}`)("push").plan, /reads uses a workspace it never asked for[^]*const workspace = yield\* made/)
})
test("with nothing provided, each check's command is as before", { timeout: 120_000 }, (t) => {
  const command = (code: string) => project(t, code)("push").hosted!.map(({ args }) => args.join(" "))
  assert.deepEqual(command(on("() => CI.all([build, deploy])")), ["--step=build --loaded", "--step=deploy --loaded"])
  assert.deepEqual(command(`export { build, deploy }\n${on("() => CI.all([build, deploy.pipe(Effect.retry({ times: 1 }), Effect.timeout(\"1 hour\"))])")}`), ["build", "deploy"])
  // A layer inside a step's own work is there when the host runs the step.
  assert.deepEqual(command(`const inner = CI.step("inner", () => Effect.gen(function* () { yield* build; yield* say((yield* Name).name()) }).pipe(Effect.provideService(Name, { name: () => "in" })))\n${on("() => CI.all([build, inner])")}`), ["--step=inner --needs=build --loaded"])
})

const http = `const Http = Context.Reference("Http", { defaultValue: () => ({ name: () => "default" }) })
const mine = { name: () => "mine" }, withHttp = Effect.provideService(Http, mine)
const inner = CI.step("inner", function* () { yield* say("inner-" + (yield* Http).name()) })
const a = CI.step("a", function* () { yield* inner.pipe(withHttp); yield* say("a") })
`
test("a shared step uses a service that only one of its users provides: refused, whoever asks first", { timeout: 120_000 }, (t) => {
  const refused = (code: string, sentence: string) => {
    const { whole, plan } = project(t, http + code)("push")
    for (const text of [whole.text, plan]) assert.ok(text.includes(sentence), text)
    assert.notEqual(whole.status, 0)
  }
  const sentence = "Step inner runs once and uses the service Http: a provides it, b doesn't. Provide the same value in both places, or inside inner. If you want both, make two steps"
  const b = `const b = CI.step("b", function* () { yield* inner; yield* say("b") })\n`
  refused(b + on("function* () { yield* a; yield* b }"), sentence)
  refused(b + on("function* () { yield* b; yield* a }"), sentence)
  refused(b + on("() => CI.all([a, b])"), sentence)
  refused(on("function* () { yield* inner; yield* a }"), sentence.replace("b doesn't", "the workflow doesn't"))
  // Used further in, and where something else is provided or opened around the use.
  refused(`const mid = CI.step("mid", function* () { yield* inner })
const c = CI.step("c", function* () { yield* mid.pipe(withHttp) }), d = CI.step("d", function* () { yield* mid })\n${on("function* () { yield* c; yield* d }")}`, "Step mid runs once and uses the service Http: c provides it, d doesn't.")
  refused(`const deep = CI.step("deep", () => Effect.gen(function* () { yield* Effect.all([Effect.gen(function* () { yield* say("deep-" + (yield* Http).name()) })], { concurrency: 2 }) }).pipe(production, Effect.scoped, Effect.withSpan("x"), Effect.provide(Layer.succeed(Name, { name: "n" }))))
const e = CI.step("e", function* () { yield* deep.pipe(withHttp) }), f = CI.step("f", function* () { yield* deep })\n${on("function* () { yield* f; yield* e }")}`, "Step deep runs once and uses the service Http: e provides it, f doesn't.")
})

test("a shared step gets another setting from each: refused, unless it is the same or it doesn't use it", { timeout: 120_000 }, (t) => {
  const release = (stage: string) => `const release = CI.step("release", function* () { yield* build.pipe(Effect.provideService(Stage, "${stage}")); yield* say("release") })\n`
  const refused = (code: string, sentence: string) => {
    const { whole, plan } = project(t, code)("push")
    for (const text of [whole.text, plan]) assert.ok(text.includes(sentence), text)
    assert.notEqual(whole.status, 0)
  }
  const doesNot = "Step build runs once and uses the service Stage: release provides it, the workflow doesn't. Provide the same value in both places, or inside build. If you want both, make two steps"
  refused(release("production") + on("function* () { yield* build; yield* release }"), doesNot)
  refused(release("production") + on("function* () { yield* release; yield* build }"), doesNot)
  refused(release("production") + on("function* () { yield* build.pipe(Effect.provideService(Stage, 'preview')); yield* release }"), "the workflow and release provide different values.")
  same(t, release("production") + on("function* () { yield* build.pipe(production); yield* release }"), ["said-build-production", "said-release"])
  same(t, release("production") + on("() => release"), ["said-build-production", "said-release"])
  // A layer, provided in two places: made twice, and the same.
  same(t, `const live = Layer.effect(Name, Effect.sync(() => ({ name: () => "live" }))), named = CI.step("named", function* () { yield* say("named-" + (yield* Name).name()) })
const a = CI.step("a", function* () { yield* named.pipe(Effect.provide(live)) }), b = CI.step("b", function* () { yield* named.pipe(Effect.provide(live)) })\n${on("function* () { yield* a; yield* b }")}`, ["said-named-live"])
  // `other` doesn't use it.
  same(t, `const other = CI.step("other", function* () { yield* say("other") }), c = CI.step("c", function* () { yield* other.pipe(production); yield* say("c") })\n${on("function* () { yield* other; yield* c }")}`, ["said-c", "said-other"])
})

test("a service only one user provides, and nobody shares: as before", { timeout: 120_000 }, (t) => {
  // `build` doesn't use it.
  same(t, `${http}const c = CI.step("c", () => Effect.gen(function* () { yield* build; yield* say("c-" + (yield* Http).name()) }).pipe(withHttp))\n${on("function* () { yield* build; yield* c }")}`, ["said-build-staging", "said-c-mine"])
  // Every user provides it.
  same(t, `${http}const b = CI.step("b", function* () { yield* inner.pipe(withHttp); yield* say("b") })\n${on("() => CI.all([a, b])")}`, ["said-a", "said-b", "said-inner-mine"])
  // The step provides its own.
  same(t, `${http}const own = CI.step("own", () => Effect.gen(function* () { yield* say("own-" + (yield* Http).name()) }).pipe(Effect.provideService(Http, { name: () => "own" })))
const c = CI.step("c", function* () { yield* own.pipe(withHttp); yield* say("c") })\n${on("function* () { yield* own; yield* c }")}`, ["said-c", "said-own-own"])
  // One user.
  same(t, http + on("() => a"), ["said-a", "said-inner-mine"])
})
