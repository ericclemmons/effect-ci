// A pass on main never stands for a branch on which the step would do something else: whatever way the step
// learns what started the run, another value runs it again. A step that doesn't ask is reused on every branch.
// The real CLI runs twice in one checkout with one cache, as main and as a branch.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href

const project = (t: test.TestContext, workflow: string) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-event-replay-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), '{"name":"event-replay","private":true,"type":"module"}')
  // Written by the first install otherwise, which makes the checkout dirty: part of the event.
  writeFileSync(join(root, "package-lock.json"), '{"name":"event-replay","lockfileVersion":3,"requires":true,"packages":{"":{"name":"event-replay"}}}\n')
  writeFileSync(join(root, ".gitignore"), ".effect-ci\nhome\n")
  writeFileSync(join(root, "app.txt"), "app\n")
  writeFileSync(join(root, "ref.sh"), 'cat app.txt; echo "ref=[$GITHUB_REF] event=[$EFFECT_CI_EVENT] sha=[$GITHUB_SHA]"\n')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}\n${workflow}`)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  /** Runs as a push to `branch` (or another event) and says what it printed. */
  return (branch: string, { event = "push", sha = "a", target = ["verify"] as ReadonlyArray<string>, fails = false, extra = {} as Record<string, string> } = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", ...target, "--format=text"], { cwd: root, encoding: "utf8",
      env: { PATH: process.env.PATH!, HOME: join(root, "home"), CI: "1", EFFECT_CI_EVENT: event, GITHUB_REF: `refs/heads/${branch}`, GITHUB_SHA: sha.repeat(40), ...extra } as unknown as NodeJS.ProcessEnv })
    const output = stdout + stderr
    assert.equal(status === 0, !fails, output)
    return { output, reused: /⚡ verify/.test(output) }
  }
}
const step = (body: string) => `export const verify = CI.step("verify", function* () { const w = yield* CI.workspace; ${body} })
export default CI.workflow("w", function* () { yield* verify })\n`

const asks: Readonly<Record<string, string>> = {
  "the event in the step": step('const event = yield* CI.WorkflowEvent; yield* w.exec(event.ref === "refs/heads/main" ? "cat app.txt; echo quick" : "cat app.txt; echo full")'),
  "all of the event": step('yield* w.exec(`cat app.txt; echo ${(JSON.stringify(yield* CI.WorkflowEvent)).length > 0}`)'),
  "a condition in the step": `const more = CI.step("more", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt; echo more") })
${step('const ran = yield* CI.when(more, CI.Condition.ref("refs/heads/main")); yield* w.exec(`cat app.txt; echo ${ran ? "quick" : "full"}`)')}`,
  "a step it depends on": `const kind = CI.step("kind", function* () { const event = yield* CI.WorkflowEvent; return event.ref === "refs/heads/main" ? "quick" : "full" })
${step('const which = yield* kind; yield* w.exec(`cat app.txt; echo ${which}`)')}`,
  "a declared variable": step('yield* CI.env("GITHUB_REF"); yield* w.exec("sh ref.sh")'),
}
for (const [name, workflow] of Object.entries(asks)) test(`a step that uses ${name} runs again on another branch`, { timeout: 60_000 }, t => {
  const run = project(t, workflow)
  assert.equal(run("main").reused, false)
  assert.equal(run("main").reused, true, "the same branch")
  assert.equal(run("feature").reused, false, "another branch")
  assert.equal(run("feature").reused, true, "its own pass counts there")
})

test("a step that asks what changed runs again for another commit", { timeout: 60_000 }, t => {
  const run = project(t, `export const verify = CI.step("verify", function* () { const w = yield* CI.workspace; const source = yield* CI.Source
  yield* w.exec((yield* source.changed("docs/**")) ? "cat app.txt; echo full" : "cat app.txt; echo quick") })
export default CI.workflow("w", function* () { yield* verify })\n`)
  assert.equal(run("main").reused, false)
  assert.equal(run("main", { sha: "b" }).reused, false)
})

test("a workflow that reads the event passes it on to the steps it makes", { timeout: 60_000 }, t => {
  const run = project(t, `const verify = (full: boolean) => CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec(full ? "cat app.txt; echo full" : "cat app.txt; echo quick") })
export const all = CI.on({ Push: ({ ref }) => verify(ref !== "refs/heads/main"), MergeQueue: () => verify(true) })
export default all\n`)
  const as = (branch: string, event = "push") => run(branch, { event, target: ["all"] })
  assert.match(as("main").output, /quick/)
  assert.equal(as("main").reused, true)
  assert.match(as("feature").output, /full/)
  assert.equal(as("main", "merge_group").reused, false, "another handler")
})

test("two steps with one id, of which the event picks one, never stand for each other", { timeout: 60_000 }, t => {
  const made = `const verify = (what: string) => CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt; echo " + what) })
const quick = verify("quick"), full = verify("full")\n`
  const byEvent = project(t, `${made}export const all = CI.on({ Push: () => quick, MergeQueue: () => full })\nexport default all\n`)
  assert.match(byEvent("main", { target: ["all"] }).output, /quick/)
  assert.match(byEvent("main", { target: ["all"], event: "merge_group" }).output, /full/)
})

test("a step that doesn't ask is reused on every branch, commit and event, and gets none of it", { timeout: 60_000 }, t => {
  const run = project(t, step('yield* w.exec("sh ref.sh")'))
  assert.match(run("main").output, /ref=\[\] event=\[\] sha=\[\]/)
  const { output, reused } = run("feature", { event: "merge_group", sha: "b" })
  assert.equal(reused, true)
  assert.doesNotMatch(output, /hidden/, "no news when nothing used them")
})

test("CI.env gives a command the commit, and a new one runs it again", { timeout: 60_000 }, t => {
  const run = project(t, step('yield* CI.env("GITHUB_SHA"); yield* w.exec("sh ref.sh")'))
  assert.match(run("main").output, /ref=\[\] event=\[\] sha=\[a{40}\]/)
  assert.equal(run("feature").reused, true, "it didn't ask for the branch")
  assert.match(run("main", { sha: "b" }).output, /sha=\[b{40}\]/)
})

test("a step with an optional name runs again when somebody sets it, or takes it away", { timeout: 60_000 }, t => {
  const run = project(t, step('yield* CI.optional(CI.env("MY_TOKEN")); yield* w.exec("cat app.txt")')), set = { extra: { EFFECT_CI_ENV: "MY_TOKEN", MY_TOKEN: "made-up-token" } }
  assert.deepEqual([{}, {}, set, set, {}].map(options => run("main", options).reused), [false, true, false, true, false])
})

test("ci.ts can't read them unseen, and is told how to ask", { timeout: 60_000 }, t => {
  const run = project(t, `const main = process.env.GITHUB_REF === "refs/heads/main"\n${step('yield* w.exec(main || process.env["GITHUB_REF"] ? "cat app.txt; echo quick" : "cat app.txt; echo full")')}`)
  for (const branch of ["main", "feature"]) {
    const { output } = run(branch)
    assert.match(output, /full/)
    assert.equal(output.match(/GITHUB_REF is hidden from this workflow's code\. Read yield\* CI\.WorkflowEvent/g)?.length, 1, output)
  }
})

test("a command that names one says how to get it; a failure that names none doesn't", { timeout: 60_000 }, t => {
  assert.match(project(t, step(`yield* w.exec('cat app.txt; echo "$GITHUB_REF"')`))("main").output, /GITHUB_REF is hidden from this step\. Add yield\* CI\.env\("GITHUB_REF"\) if it needs it\./)
  const { output } = project(t, step('yield* w.exec("cat app.txt; exit 1")'))("main", { fails: true })
  assert.doesNotMatch(output, /hidden from this step/)
})

test("the host is told what each run used of its event", { timeout: 60_000 }, t => {
  const told = (workflow: string, target?: ReadonlyArray<string>, again = false, more: Readonly<Record<string, string>> = {}) => {
    const run = project(t, workflow), path = join(realpathSync(tmpdir()), `effect-ci-told-${process.pid}.json`)
    const options = { ...(target ? { target } : {}), extra: { EFFECT_CI_HOST_VARIABLES: path, ...more } }
    try {
      run("main", options)
      if (again) { rmSync(path); assert.equal(run("main", options).reused, true) }
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).sort() : undefined
    } finally { rmSync(path, { force: true }) }
  }
  assert.deepEqual(told(step('yield* w.exec("sh ref.sh")')), [])
  // As the host runs each of a pushed commit's checks: by its export, never through the handlers.
  assert.deepEqual(told(`export const verify = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("sh ref.sh") })
export default CI.on({ Push: () => verify, MergeQueue: () => verify })\n`), [])
  // One without an export runs by itself too (`--loaded`, from the plan): the handler counts only where it may hand it something, or the event picks another.
  const unexported = `const verify = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("sh ref.sh") })\n`
  assert.deepEqual(told(`${unexported}export default CI.on(["Push", "MergeQueue"], function* () { yield* verify })\n`, ["--step=verify", "--loaded"]), [])
  assert.deepEqual(told(`${unexported}export default CI.on({ Push: () => verify, MergeQueue: verify })\n`, ["--step=verify", "--loaded"]), [])
  assert.deepEqual(told(`${unexported}export default CI.on(["Push", "MergeQueue"], function* ({ ref }) { if (ref) yield* verify })\n`, ["--step=verify", "--loaded"]), [], "choosing is the plan's")
  const hosted = (workflow: string, target = ["--step=verify", "--loaded"]) => told(workflow, target, false, { EFFECT_CI_HOST_WORKSPACE: "1" })
  const shards = `const tests = ["verify", "more"].map(id => CI.step(id, function* () { const w = yield* CI.workspace; yield* w.exec("sh ref.sh", { trace: false }) }))\n`
  assert.deepEqual(hosted(`${shards}export default CI.on({ Push: CI.all(tests), MergeQueue: CI.all(tests) })\n`), [])
  assert.deepEqual(hosted(`${shards}export default CI.on({ Push: CI.all(tests), MergeQueue: CI.all(tests) })\n`, ["--step=verify", "--needs=more", "--loaded"]), [])
  assert.deepEqual(hosted(`${unexported}const other = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt") })
export default CI.on({ Push: verify, MergeQueue: other })\n`), ["EFFECT_CI_EVENT"], "two of one id: the event picks")
  assert.deepEqual(hosted(`${unexported}export default CI.on({ Push: CI.always(verify), MergeQueue: verify })\n`), ["EFFECT_CI_EVENT"], "and one of them always runs")
  assert.deepEqual(hosted(`${unexported.replace("yield* w.exec", 'yield* CI.env("GITHUB_REF"); yield* w.exec')}export default CI.on({ Push: verify, MergeQueue: CI.all([verify]) })\n`), ["GITHUB_REF"], "what the step itself uses counts")
  const state = `let where = "unset"\nconst verify = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt; echo where=" + where) })\n`
  for (const [form, handler] of Object.entries({
    "in a handler": 'function* () { where = "production"; yield* verify }',
    "in a workflow": 'CI.workflow("w", function* () { where = "production"; yield* verify })',
    "in an Effect": 'Effect.suspend(() => { where = "production"; return verify })',
  })) assert.deepEqual(hosted(`import * as Effect from ${JSON.stringify(import.meta.resolve("effect/Effect"))}\n${state}export default CI.on({ Push: ${handler}, MergeQueue: verify })\n`), ["EFFECT_CI_EVENT"], `what the step reads is set ${form}`)
  assert.deepEqual(told(asks["the event in the step"]!), ["GITHUB_REF"])
  assert.deepEqual(told(asks["the event in the step"]!, undefined, true), ["GITHUB_REF"], "a replay too")
  assert.deepEqual(told(asks["a declared variable"]!), ["GITHUB_REF"])
  assert.deepEqual(told(asks["all of the event"]!), ["EFFECT_CI_EVENT", "EFFECT_CI_EVENT_PAYLOAD", "EFFECT_CI_REVISION", "GITHUB_REF"])
})

test("on a host a step keeps what only a handler adds to it", { timeout: 60_000 }, t => {
  const steps = `const undo = CI.step("undo", function* () { const w = yield* CI.workspace; yield* w.exec("echo UNDONE") })
const verify = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt; exit 1") })\n`
  for (const workflow of [
    'CI.on(["Push", "MergeQueue"], function* () { yield* verify.pipe(CI.rollback(undo)) })',
    'CI.on({ Push: function* () { yield* verify.pipe(CI.rollback(undo)) }, MergeQueue: verify })',
    'CI.workflow("w", function* () { yield* verify.pipe(CI.rollback(undo)) })',
  ]) assert.match(project(t, `${steps}export default ${workflow}\n`)("main", { target: ["--step=verify"], fails: true, extra: { EFFECT_CI_HOST_WORKSPACE: "1" } }).output, /UNDONE/, workflow)
  const always = project(t, `${steps.replace("; exit 1", "")}export default CI.on({ Push: function* () { yield* CI.always(verify) }, MergeQueue: verify })\n`)
  const run = () => always("main", { target: ["--step=verify"], extra: { EFFECT_CI_HOST_WORKSPACE: "1" } })
  run()
  assert.equal(run().reused, false, "CI.always in a handler")
})
