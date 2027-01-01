import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { RunSteps } from "@effect-ci/app/run-steps"
import { hostSteps, runJson, type StepTime } from "./run-record.ts"
import { renderWaterfall } from "./waterfall.ts"

test("ci run ends with its waterfall: what ran and why, what failed and what waits for it, one line when nothing changed; ci profile shows the run's calls", { timeout: 120_000 }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-waterfall-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents")); mkdirSync(join(root, "src"))
  const write = (name: string, text: string) => writeFileSync(join(root, name), text)
  write("package.json", '{"name":"app","type":"module","private":true}'); write(".gitignore", ".effect-ci\nnode_modules\n"); write("src/a.txt", "a\n"); write("src/b.txt", "b\n")
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(new URL("../../ci/src/index.ts", import.meta.url).href)}
export const lint = CI.step("lint", function* () { const w = yield* CI.workspace; yield* w.exec("cat src/a.txt") })
export const test = CI.step("test", function* () { const w = yield* CI.workspace; yield* w.exec("cat src/b.txt") })
export const build = CI.step("build", function* () { yield* CI.all([lint, test]); const w = yield* CI.workspace; yield* w.exec("sleep 1; cat src/a.txt; test ! -e src/bad") })
export const tell = CI.step("tell", function* () { const w = yield* CI.workspace; yield* w.exec("echo $API_KEY", { env: { API_KEY: "hunter2-hunter2" } }) })
export const ship = CI.step("ship", function* () { yield* build; const w = yield* CI.workspace; yield* w.exec("cat package.json") })
export default CI.on(["Push"], ship)\n`)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first")
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|AI_AGENT|EFFECT_CI|FORCE_COLOR|NODE_)/.test(name)))
  const ci = (...args: ReadonlyArray<string>) => spawnSync(process.execPath, [fileURLToPath(new URL("effect-ci.ts", import.meta.url)), ...args, "--format=text"], { cwd: root, encoding: "utf8", env })
  const ending = (text: string) => text.slice(text.search(/^[✓×] (passed|nothing|\S+ failed) /m))

  const first = ending(ci("run").stdout)
  assert.match(first, /^✓ passed in \d+\.\d s +ran \d$/m); assert.match(first, /^ {2}build +\d+\.\d s +█+ {2}← longest$/m)
  assert.ok(!first.includes("CI execution summary"))
  ci("run") // Its install is another command than the first one's.
  assert.match(ci("run").stdout, /\n\n✓ passed in \d+\.\d s +reused \d\n\n( {2}⚡ \w+ +reused: inputs unchanged\n)+\nci profile · every call\n(\nLooks stale\? --force runs everything again\n)?$/)

  write("src/a.txt", "a2\n")
  const changed = ending(ci("run").stdout)
  assert.match(changed, /^ {2}⚡ test +reused: inputs unchanged$/m); assert.match(changed, /^ {2}lint +\d\.\d s +█+ {2}src\/a\.txt changed$/m)
  // What `ci profile` shows is the last run's calls, and it runs nothing.
  const profile = ci("profile").stdout
  assert.match(profile, /^ci run · /); assert.match(profile, /^lint ran: src\/a\.txt changed$/m); assert.match(profile, /build +exec +\$ sleep 1; cat src\/a\.txt/); assert.match(profile, /^CI total: \d+\.\d\d s, not covered: /m)

  // What is in a command, each with its own time.
  assert.match(profile, /^ +\d+\.\d\d +(0\.[89]\d|1\.[0-2]\d) +sleep 1 +█+$/m)

  // The same run as an OpenTelemetry trace: every span in one tree, a reused step with why, a script's commands below their command.
  const otlp = (...args: ReadonlyArray<string>) => spawnSync(process.execPath, [fileURLToPath(new URL("effect-ci.ts", import.meta.url)), "profile", ...args, "--format=otlp"], { cwd: root, encoding: "utf8", env })
  type Span = { spanId: string; parentSpanId?: string; name: string; startTimeUnixNano: string; endTimeUnixNano: string; status?: { code: number }; links?: ReadonlyArray<{ spanId: string }>; attributes: ReadonlyArray<{ key: string; value: Record<string, unknown> }> }
  const trace = otlp().stdout, spans: ReadonlyArray<Span> = JSON.parse(trace).resourceSpans[0].scopeSpans[0].spans, span = (name: string) => spans.find(each => each.name === name)!
  const said = (name: string, key: string) => Object.values(span(name).attributes.find(each => each.key === key)?.value ?? {})[0]
  const above = (each: Span): ReadonlyArray<string> => { const parent = spans.find(({ spanId }) => spanId === each.parentSpanId); return parent ? [parent.name, ...above(parent)] : [] }
  assert.deepEqual(spans.filter(each => !each.parentSpanId).map(each => each.name), ["ci run"]); assert.ok(spans.every(each => each === span("ci run") || above(each).at(-1) === "ci run"))
  assert.deepEqual([said("lint", "effect_ci.reused"), said("lint", "effect_ci.why"), said("test", "effect_ci.reused"), said("test", "effect_ci.why")], [false, "src/a.txt changed", true, "inputs unchanged"])
  assert.deepEqual(above(span("sleep 1")).slice(1), ["build", "ci run"])
  const slept = Number(BigInt(span("sleep 1").endTimeUnixNano) - BigInt(span("sleep 1").startTimeUnixNano)) / 1e6; assert.ok(slept > 500 && Math.abs(Number(BigInt(span("ci run").startTimeUnixNano) / 1_000_000n) - Date.now()) < 120_000)
  assert.ok(span("build").links!.some(({ spanId }) => spanId === span("lint").spanId)); assert.equal(span("build").status!.code, 1)
  assert.equal(otlp().stdout, trace, "the same run, the same ids")
  assert.ok(!otlp("build").stdout.includes('"name":"ship"') && otlp("build").stdout.includes('"name":"sleep 1"'))
  assert.equal(otlp("tell").status, 2)

  // One step: its calls and those of the steps it needed. Reused, it is the run that did the work. It has a commit's name too.
  git("branch", "test")
  const build = ci("profile", "build").stdout
  assert.match(build, /^build · ci run · /); assert.match(build, / install +(effect-ci|exec) /); assert.ok(!/ (ci|ship) +(effect-ci|exec) /.test(build), build); assert.match(build, /^Total: \d+\.\d\d s/m)
  assert.match(ci("profile", "test").stdout, /^test reused from (r-\w+) · \d\.\d s then\ntest · ci run · .* · \1\n/)
  assert.equal(ci("profile", "tell").stdout, "tell hasn't run here yet: ci run tell\n")

  write("src/bad", "")
  write("src/b.txt", "b2\n")
  const failed = ci("run")
  assert.equal(failed.status, 1)
  assert.match(ending(failed.stdout), /^× build failed in /); assert.match(ending(failed.stdout), /^ {2}build .*█ {2}× failed/m); assert.match(ending(failed.stdout), /^ {2}– ship waits for build$/m)
  assert.match(ending(ci("run").stdout), /^ {2}build .*× failed/m)

  assert.match(ending(ci("run", "tell").stdout), /^✓ passed/)
  const told = otlp("tell").stdout; assert.ok(told.includes('"name":"$ echo $API_KEY"') && !told.includes("hunter2") && !told.includes(root), told)
  // The same for a program, small, and the whole of it on request.
  rmSync(join(root, "src/bad")); write("src/a.txt", "a3\n"); write("src/b.txt", "b3\n")
  const json = (...args: ReadonlyArray<string>) => JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL("effect-ci.ts", import.meta.url)), ...args, "--format=json"], { cwd: root, encoding: "utf8", env }).stdout)
  const small = json("run"), step = (id: string) => small.steps.find((each: { id: string }) => each.id === id)
  assert.deepEqual([small.schemaVersion, small.ok, small.longest, small.reused.includes("ship")], [2, true, "build", true])
  assert.deepEqual(step("lint").why, { reason: "inputs-changed", files: ["src/a.txt"], fileCount: 1 })
  // Its last run failed, but the pass before that is kept: what changed since then is why.
  assert.deepEqual(step("build").why, { reason: "inputs-changed", files: ["src/a.txt"], fileCount: 1 })
  assert.ok(step("build").timeMs.exec >= 1000 && step("lint").timeMs.exec > 0)
  assert.equal(small.more, `ci profile ${small.run.id} --format=json`)
  const whole = json("profile", small.run.id)
  assert.equal(whole.run.id, small.run.id); assert.ok(whole.steps.find((each: { id: string }) => each.id === "build").calls.some((call: { name: string }) => call.name.startsWith("$ sleep 1; ")))
  assert.deepEqual([json("run", "tell").steps.at(-1).why.reason, json("run", "tell", "--force").steps.at(-1).why.reason], ["not-reusable", "forced"])
  const last = json("profile", "build"), again = json("profile", small.run.id, "build")
  assert.deepEqual([last.step, ["ship", "lint", "test"].map(id => last.steps.some((each: { id: string }) => each.id === id)), last.run.id], ["build", [false, true, true], small.run.id])
  assert.deepEqual(again.steps, last.steps)
  assert.deepEqual(json("profile", "nothing"), { schemaVersion: 2, ok: true, command: "profile", step: "nothing", steps: [], more: "ci run nothing" })
  const kept = join(root, ".effect-ci/cache/node_modules/runs"), records = readdirSync(kept)
  assert.equal(records.length, 10)
  assert.ok(!records.some(name => readFileSync(join(kept, name), "utf8").includes("hunter2")))
  for (const line of `${first}\n${changed}\n${failed.stdout.slice(-900)}`.split("\n")) if (line.includes("█")) assert.ok(line.length <= 80, line)
})

test("a waterfall of many steps keeps the longest and the failed ones, says how short the others were, and fits 80 columns", () => {
  const step = (id: string, startMs: number, durationMs: number, more: Partial<StepTime> = {}): StepTime => ({ id, status: "ran", startMs, durationMs, ...more })
  const steps = [...Array.from({ length: 27 }, (_, index) => step(`check ${index}`, index * 100, 300 + index)), step("a-very-long-name-for-one-single-check", 0, 30_000), step("broken", 100, 10, { status: "failed" }),
    ...Array.from({ length: 30 }, (_, index): StepTime => ({ id: `kept ${index}`, status: "reused" })), { id: "ship", status: "skipped", why: { reason: "waits-for", step: "broken" } } satisfies StepTime]
  const lines = renderWaterfall({ ok: false, totalMs: 31_000, steps }).split("\n")
  assert.ok(lines.every(line => line.length <= 80), lines.join("\n"))
  assert.equal(lines.filter(line => line.startsWith("  ⚡ kept ")).length, 30, "each reused step has its line")
  assert.ok(lines.slice(2, -2).length <= 12 + 30)
  assert.match(lines.join("\n"), /30\.0 s .*← longest/); assert.match(lines.join("\n"), /broken .*× failed/); assert.match(lines.join("\n"), /^ {2}19 others {2}under 0\.4 s each$/m)
})

test("checks reused because only the commit id changed: from which commit, in the text and the JSON", () => {
  const commit = "7ffcb8d1".repeat(5), reused = { status: "reused", commit, because: { reason: "commit-id-only" } } as const
  const steps = hostSteps([{ id: "lint", status: "reused", commit: "a".repeat(40), because: { reason: "inputs-unchanged" } }, { id: "build", ...reused }, { id: "a check with a long name, so that it has to be cut", ...reused }, { id: "test", status: "ran", start: 700, own: 3700, end: 9700 }], 0)
  const run = { ok: true, totalMs: 10_000, steps, calls: [], host: { url: "https://host.example/runs/1" } }, lines = renderWaterfall(run).split("\n")
  assert.deepEqual(lines.slice(2, 5).map(line => line.replace(/ {2,}/g, "  ")), ["  ⚡ lint  reused from aaaaaaa: inputs unchanged", "  ⚡ build  reused from 7ffcb8d: only the commit id changed", "  ⚡ a check with a long nam…  reused from 7ffcb8d: only the commit id changed"])
  assert.ok(lines.every(line => line.length <= 80), lines.join("\n"))
  const json = runJson(run)
  assert.deepEqual(json.steps?.[0], { id: "lint", status: "reused", commit: "a".repeat(40), why: { reason: "inputs-unchanged" } })
  assert.deepEqual(json.steps?.[1], { id: "build", status: "reused", commit, why: { reason: "commit-id-only" } })
  assert.deepEqual([json.steps?.length, json.reused?.length], [4, 3])
  assert.ok(!JSON.stringify(json).includes("⚡"))

  assert.match(renderWaterfall({ ...run, steps: steps.slice(1, 3) }), /^✓ passed · CI 10\.0 s +reused 2\n\n {2}⚡ build +reused from 7ffcb8d: only the commit id changed\n/)
  // An earlier run answered the push: each check is there, though none has a run.
  const seen = new RunSteps()
  seen.reused([{ check: "lint", commit, why: "same commit" }, { check: "build", commit, why: "inputs unchanged" }])
  assert.deepEqual([seen.take().runs, runJson({ ...run, steps: hostSteps(seen.take().steps, 0) }).steps?.map(({ id, why }) => [id, why])], [[], [["lint", { reason: "same-commit" }], ["build", { reason: "inputs-unchanged" }]]])
  const answered = { ...run, steps: [], host: { earlier: true, commit, why: "only the commit id changed" } } as const
  assert.match(renderWaterfall(answered), /^✓ reused from 7ffcb8d: only the commit id changed · /)
  assert.deepEqual(runJson(answered).run, { where: "host", earlier: true, commit, why: "only the commit id changed" })
})

test("a push's waterfall says what its checks ran on, and this computer's Node.js only where it is another one", () => {
  const machine = "Node.js 24.20.0 · Debian 13 x64 · 4 CPUs · 4 GB", other = "Node.js 22.19.0 · Debian 13 x64 · 2 CPUs · 8 GB"
  const run = (...machines: string[]) => ({ ok: true, totalMs: 10_000, host: { url: "https://host.example/runs/1" },
    steps: hostSteps(machines.map((machine, at) => ({ id: `step${at}`, status: "ran" as const, start: 700, own: 1500, end: 3000, machine })), 0) })
  const on = (text: string) => text.split("\n").filter(line => /^ {2}(on|here) /.test(line))
  assert.deepEqual(on(renderWaterfall(run(machine, machine), { hereNode: "24.20.0" })), [`  on ${machine}`])
  assert.deepEqual(on(renderWaterfall(run(machine, other), { hereNode: "26.15.1" })), [`  on ${machine}: step0`, `  on ${other}: step1`, "  here it is Node.js 26.15.1"])
  assert.equal(runJson({ ...run(machine), calls: [] }).steps?.[0]?.machine, machine)
})

test("a push's waterfall: two totals, each check lighter until its own command began, and why it ran", () => {
  const steps = hostSteps([{ id: "lint", status: "reused" },
    { id: "test", status: "ran", start: 700, own: 3700, end: 9700, because: { reason: "inputs-changed", files: ["src/a.ts"] } },
    { id: "build", status: "ran", start: 700, own: 3100, end: 5300, because: { reason: "setting-changed", name: "effect-ci", from: "0.1.277", to: "0.1.278" } },
    { id: "types", status: "ran", start: 700, own: 1500, end: 3000, because: { reason: "superseded", name: "9aee5cb" } },
    { id: "docs", status: "ran", start: 700, own: 1500, end: 3000 }], 0)
  const lines = renderWaterfall({ ok: true, totalMs: 10_000, steps, host: { url: "https://host.example/runs/1", pushMs: 1400 } }).split("\n")
  assert.match(lines[0]!, /^✓ passed · push 1\.4 s, then CI 10\.0 s +ran 4 · reused 1$/)
  assert.match(lines.find(line => line.startsWith("  types"))!, /░+█+ {2}its run on 9aee5cb was superseded$/)
  assert.match(lines.find(line => line.startsWith("  test"))!, /^ {2}test +9\.0 s +░+█+ {2}← longest {2}src\/a\.ts changed$/)
  assert.match(lines.find(line => line.startsWith("  build"))!, /░+█+ {2}effect-ci 0\.1\.277 → 0\.1\.278$/)
  assert.match(lines.find(line => line.startsWith("  docs"))!, /░+█+$/, "nothing where the host doesn't know")
  // Nothing ran, or a newer commit has its checks: in the host's words, and never as a failure.
  const end = (ok: boolean, host: object) => renderWaterfall({ ok, totalMs: 900, steps: [], host: { pushMs: 500, ...host } }).split("\n")[0]!.trim()
  assert.equal(end(true, { earlier: true }), "✓ nothing they read changed · push 0.5 s, then CI 0.9 s")
  assert.equal(end(true, { earlier: true, why: "already passed on feature" }), "✓ already passed on feature · push 0.5 s, then CI 0.9 s")
  assert.equal(end(false, { superseded: true }), "↷ superseded · push 0.5 s, then CI 0.9 s")
  assert.ok(lines.every(line => line.length <= 80), lines.join("\n"))
})

test("a check that waited for a free Container counts as one Container, with the time it waited", () => {
  const seen = new RunSteps(), step = (type: string, stepName: string, timestamp: number, output?: unknown) => seen.saw("run", { type, stepName, timestamp, output })
  step("step_started", `start:"test"-1`, 1000); step("step_completed", `start:"test"-1`, 1050, false)
  assert.equal(seen.take().containers, 0)
  step("wait_started", `slot:"test":granted-1`, 1100); step("wait_completed", `slot:"test":granted-1`, 3100)
  step("step_started", `start:"test"-2`, 3100); step("step_completed", `start:"test"-2`, 3200)
  step("step_started", `start:"lint"-1`, 1000); step("step_completed", `start:"lint"-1`, 1050, true)
  assert.equal(seen.take().containers, 2)
  assert.equal(seen.take().steps.find(({ id }) => id === "test")?.waitMs, 2000)
})

test("a check whose run was still going when the push stopped following it says so; the host's own steps and a run that ended don't", () => {
  const seen = new RunSteps(), step = (run: string, type: string, stepName: string, timestamp: number, output?: object) => seen.saw(run, { type, stepName, timestamp, output })
  step("branch", "step_started", `start:"checkout"-1`, 0)
  step("branch", "step_started", `start:"lint"-1`, 1000); step("branch", "step_completed", `check:"lint"-1`, 3000, { result: "passed" })
  step("branch", "step_started", `start:"test"-1`, 1000)
  step("other", "step_started", `start:"docs"-1`, 1000); seen.saw("other", { type: "workflow_errored", timestamp: 2000 })
  const asks = new RunSteps(), ship = (type: string, stepName: string, timestamp: number, output?: object) => asks.saw("main", { type, stepName, timestamp, output })
  ship("step_started", `start:"ship"-1`, 1000); ship("step_completed", "approval:request:ship-1", 3000, { approval: { stepId: "ship", title: "Ship it?" } })
  const waits = hostSteps(asks.take().steps, 0, 9000), pending = { ok: true, totalMs: 9000, steps: waits, calls: [], host: {} }
  assert.match(renderWaterfall(pending), /^⏸ ship waits for an answer/)
  assert.deepEqual([runJson(pending).longest, runJson(pending).steps], [undefined, [{ id: "ship", status: "waiting", durationMs: 8000 }]])
  ship("step_started", `start:"ship"-2`, 9500)
  assert.equal(asks.take().steps[0]!.status, "running", "answered")
  const steps = hostSteps(seen.take().steps, 0, 9000)
  assert.deepEqual(steps.map(({ id, status, durationMs }) => [id, status, durationMs]), [["lint", "ran", 2000], ["test", "running", 8000]])
  const run = { ok: true, totalMs: 9000, steps, calls: [], host: { url: "https://host.example/runs/1" } }, lines = renderWaterfall(run).split("\n")
  assert.match(lines[0]!, /ran 1 · still running 1$/)
  assert.match(lines.find(line => line.startsWith("  test"))!, /8\.0 s .*█ {2}still running$/); assert.match(lines.find(line => line.startsWith("  lint"))!, /← longest$/)
  assert.ok(lines.every(line => line.length <= 80), lines.join("\n"))
  const json = runJson(run)
  assert.deepEqual([json.longest, json.steps?.[1]], ["lint", { id: "test", status: "running", durationMs: 8000 }])
})

test("the longest check says why it ran too, cut where there is no room for all of it", () => {
  const row = (id: string, file: string, is?: "new") => renderWaterfall({ ok: true, totalMs: 18_200, steps: [{ id: "lint", status: "ran", startMs: 4000, durationMs: 7500 },
    { id, status: "ran", startMs: 4000, durationMs: 14_100, why: { reason: "inputs-changed", files: [file], fileCount: 1, ...is ? { is } : {} } }] }).split("\n").find(line => line.includes("←"))!
  assert.match(row("build", "src/App.tsx"), /█{10,} {2}← longest {2}src\/App\.tsx changed$/)
  assert.match(row("build", "src/bad.ts", "new"), /src\/bad\.ts is new$/)
  const long = row("a-check-with-a-very-long-name", "packages/web/src/components/App.tsx")
  assert.match(long, /█{10,} {2}← longest {2}packages.*…$/); assert.ok(long.length <= 80, long)
})

test("a deploy that got a no is rejected, in the push's waterfall and its JSON, and says why it started", () => {
  const seen = new RunSteps(), step = (type: string, stepName: string, timestamp: number, output?: object) => seen.saw("main", { type, stepName, timestamp, output })
  step("step_started", `start:"lint"-1`, 0); step("step_completed", `check:"lint"-1`, 5000, { result: "passed" })
  step("step_started", `start:"deploy"-1`, 5000); step("step_completed", `check:"deploy"-1`, 57_700, { result: "failed", rejected: "rejected by eric", because: { reason: "asks-approval" } })
  const run = { ok: false, totalMs: 87_000, steps: hostSteps(seen.take().steps, 0), calls: [], host: {} }, shown = renderWaterfall(run)
  assert.match(shown, /^× deploy rejected · /); assert.match(shown, /× rejected {2}asks for approval$/m)
  assert.deepEqual(runJson(run).steps?.[1], { id: "deploy", status: "failed", rejected: true, durationMs: 52_700, why: { reason: "asks-approval" }, timeMs: { exec: 52_700 } })
})

test("a run only waits for a person while nothing else in it goes on, and no longer once the answer arrived", () => {
  const steps = new RunSteps(), saw = (type: string, stepName: string, output?: unknown) => steps.saw("run", { type, timestamp: 1, stepName, output })
  saw("step_completed", `slot:"ship"-1`); saw("step_started", `start:"lint"-1`)
  saw("step_completed", "approval:request:ship:ship-1", { approval: { stepId: "ship", title: "Ship it?" } })
  assert.deepEqual(steps.waiting("run"), [], "lint still runs")
  saw("step_completed", `check:"lint"-1`, { result: "failed" })
  assert.deepEqual(steps.waiting("run"), ["ship"])
  // Its machine is let go while it waits; the answer asks for one again.
  saw("step_completed", `pause:"ship"#1-1`)
  assert.deepEqual(steps.waiting("run"), ["ship"]); assert.deepEqual(steps.waiting("other"), [])
  saw("step_started", `slot:"ship"#2-1`)
  assert.deepEqual(steps.waiting("run"), [])
})

test("a checkout has a row when it took a while, and is never a step that ran, however long it took", () => {
  const ended = (checkoutMs: number) => {
    const steps: ReadonlyArray<StepTime> = [{ id: "checkout", status: "ran", startMs: 0, durationMs: checkoutMs, checkout: true, ...(checkoutMs < 250 ? { quiet: true } : {}) },
      { id: "lint", status: "ran", startMs: checkoutMs, durationMs: 1000, needs: ["checkout"], why: { reason: "first-run" } }, { id: "test", status: "ran", startMs: checkoutMs, durationMs: 400, needs: ["checkout"], why: { reason: "first-run" } }]
    return { ok: true, totalMs: checkoutMs + 1000, steps, calls: [] }
  }
  for (const took of [1, 300, 5000]) {
    const run = ended(took), text = renderWaterfall(run), json = runJson(run)
    assert.match(text, /^✓ passed in .* ran 2\n/, `${took} ms`)
    assert.match(text, /^ {2}lint .*← longest$/m)
    assert.doesNotMatch(text, /first run/)
    assert.equal(/^ {2}checkout /m.test(text), took >= 250)
    assert.equal(json.longest, "lint")
    assert.deepEqual(json.run && json.steps?.filter(step => step.status === "ran" && !("checkout" in step)).map(step => step.id), ["lint", "test"])
  }
  // Nothing else ran.
  assert.match(renderWaterfall({ ...ended(5000), steps: ended(5000).steps.slice(0, 1) }), /^✓ passed in 6\.0 s\s*\n\n {2}checkout /)
})

test("a real run says which step only checked out, forced or not", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-checkout-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(new URL("../../ci/src/index.ts", import.meta.url).href)}
import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
const code = CI.step("code", function* () { const w = yield* (yield* CI.Source).checkout(); yield* Effect.sleep(400); return w })
export const asks = CI.step("asks", function* () { yield* Effect.sleep(400); return "an answer" })
export const more = CI.step("more", function* () { const w = yield* (yield* CI.Source).checkout(); execFileSync("sleep", ["0.4"]); return w })
export const lint = CI.step("lint", function* () { yield* asks; yield* more; yield* (yield* code).exec("echo ok") })
export default CI.on(["Push"], lint)\n`)
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "first"]]) execFileSync("git", args, { cwd: root })
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|AI_AGENT|EFFECT_CI|FORCE_COLOR|NODE_)/.test(name)))
  const ci = (...args: ReadonlyArray<string>) => { const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("effect-ci.ts", import.meta.url)), ...args], { cwd: root, encoding: "utf8", env }); assert.equal(status, 0, stdout + stderr); return stdout }
  const text = ci("run", "--force", "--format=text")
  // Each took 0.4 s and ran no command of the workspace. Only `code` did nothing but check out.
  assert.match(text, /^✓ passed in .* ran 3$/m); assert.match(text, /^ {2}code +0\.[4-9] s/m)
  const profile = ci("profile", "--format=text")
  assert.match(profile, /^lint ran: --force, after asks, more$/m); assert.match(profile, /^more ran: --force, after asks$/m); assert.doesNotMatch(profile, /^code ran/m)
  for (const args of [["profile", "--format=json"], ["run", "--force", "--format=json"]]) {
    const { steps, longest } = JSON.parse(ci(...args)) as { steps: ReadonlyArray<{ id: string; checkout?: true }>; longest: string }
    assert.deepEqual(steps.filter(step => step.checkout).map(step => step.id), ["code"], args.join(" ")); assert.notEqual(longest, "code")
  }
})
