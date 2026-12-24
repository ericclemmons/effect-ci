// A host runs each step by itself, so a time limit or another try that ci.ts puts around one from outside can't count there. It stops
// the plan, and `ci run` too, with the option that does count. The same around other work, or inside a step, is ordinary Effect.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { type TestContext } from "node:test"

const cli = fileURLToPath(new URL("./hosted.ts", import.meta.url))
/** What `ci run` says of it, and a host's plan. */
const both = (t: TestContext, push: string, failed = "[]") => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-limits-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), '{"name":"limits","private":true,"type":"module"}')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "effect-ci"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as fs from "node:fs"
const say = (what) => Effect.flatMap(CI.workspace, (workspace) => workspace.exec("echo said-" + what))
const build = CI.step("build", () => say("build")), test = CI.step("test", () => say("test"))
const serve = CI.step("serve", () => Effect.flatMap(CI.workspace, (workspace) => workspace.exec("touch ready")))
const limited = CI.step("limited", () => say("limited"), { timeout: "1 minute" }), tries = CI.step("tries", () => say("tries"), { retries: { limit: 1, delay: "1 second" } })
const inside = CI.step("inside", () => Effect.gen(function* () { yield* build; yield* say("inside") }).pipe(Effect.retry({ times: 1 }), Effect.timeout("1 minute")))
export default CI.on({ Push: () => ${push} })
`)
  const run = (args: ReadonlyArray<string>, host: Readonly<Record<string, string>>) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, CI: "true", NODE_NO_WARNINGS: "1", EFFECT_CI_NO_LOCAL: "1",
      EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main", ...host } as unknown as NodeJS.ProcessEnv })
    return { status, text: stdout + stderr }
  }
  return [run(["run", "--format=text"], {}), run(["plan", "--format=json"], { EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_FAILED_CHECKS: failed })]
}
const late = /ci\.ts stops waiting for step build after a time.*CI\.step\(\\?"build\\?", …, \{ timeout: /, again = /Step build runs once, so Effect\.retry or Effect\.repeat around it can't run it again.*retries: /
for (const [name, push, sentence] of [
  ["Effect.timeout", "build.pipe(Effect.timeout('1 second'))", late],
  ["Effect.timeoutOrElse", "build.pipe(Effect.timeoutOrElse({ duration: '1 second', orElse: () => Effect.fail(new Error('late')) }))", late],
  ["Effect.timeoutOption", "build.pipe(Effect.timeoutOption('1 second'))", late],
  ["a race with a sleep", "Effect.race(build, Effect.sleep('1 second'))", late],
  ["a time limit around several", "CI.all([build, test]).pipe(Effect.timeout('1 hour'))", late],
  ["one around the workflow's code", "Effect.gen(function* () { yield* Effect.log('x'); yield* build; yield* test }).pipe(Effect.timeout('1 hour'))", late],
  ["one whose failure is caught", "build.pipe(Effect.timeout('1 second'), Effect.catch(() => Effect.void))", late],
  ["Effect.retry", "build.pipe(Effect.retry({ times: 2 }))", again],
  ["Effect.retry around several", "CI.all([build, test]).pipe(Effect.retry({ times: 2 }))", again],
  ["Effect.repeat", "build.pipe(Effect.repeat({ times: 2 }))", again],
  ["Effect.retry whose failure is ignored", "build.pipe(Effect.retry({ times: 2 }), Effect.exit)", again],
] as const) test(`stops: ${name}`, (t) => {
  for (const { status, text } of both(t, push)) { assert.match(text, sentence); assert.doesNotMatch(text, /said-/); assert.notEqual(status, 0) }
})

for (const [name, push] of [
  ["a step's own options", "CI.all([limited, tries])"],
  ["inside a step, also around one it asks for", "inside"],
  ["around other work before a step", "Effect.gen(function* () { yield* Effect.succeed(1).pipe(Effect.timeout('1 second'), Effect.retry({ times: 2 })); yield* build })"],
  ["around a sleep before it", "Effect.gen(function* () { yield* Effect.sleep('50 millis').pipe(Effect.timeout('1 second')); yield* build })"],
  ["around other work beside it", "Effect.all([build, Effect.sleep('50 millis').pipe(Effect.timeout('1 second'))], { concurrency: 2 })"],
  ["a sleep beside it", "Effect.all([build, Effect.sleep('50 millis')], { concurrency: 2 })"],
  ["a delay before it", "build.pipe(Effect.delay('10 millis'))"],
  ["tries until something is ready, then a step", "Effect.gen(function* () { let n = 0; yield* Effect.suspend(() => ++n > 2 ? Effect.void : Effect.fail('no')).pipe(Effect.retry({ times: 5 })); yield* build })"],
  ["a loop beside it", "Effect.gen(function* () { yield* Effect.forkChild(Effect.forever(Effect.sleep('20 millis'))); yield* build })"],
] as const) test(`goes on: ${name}`, (t) => {
  for (const { status, text } of both(t, push)) assert.equal(status, 0, text)
})

// What fails interrupts the steps beside it. That is no time limit.
test("goes on: a step beside a wait that only a real run can end", (t) => {
  const [run, planned] = both(t, `Effect.all([build, Effect.gen(function* () { yield* serve
    yield* Effect.suspend(() => fs.existsSync("ready") ? Effect.void : Effect.fail(new Error("not ready"))).pipe(Effect.retry({ times: 3, schedule: Schedule.spaced("100 millis") })) })], { concurrency: 2 })`)
  assert.equal(run!.status, 0, run!.text)
  assert.match(run!.text, /said-build/)
  assert.doesNotMatch(planned!.text, late)
})
test("goes on: a step beside one that failed, which the workflow recovers from", (t) => {
  const [, planned] = both(t, `Effect.all([Effect.sleep("10 millis").pipe(Effect.andThen(test)), build], { concurrency: 2 }).pipe(Effect.catch(() => limited))`, '[{"id":"test","own":true}]')
  assert.equal(planned!.status, 0, planned!.text)
  assert.match(planned!.text, /"limited"/)
})
