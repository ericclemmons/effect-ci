// What a handler reads of the event to choose its steps is the plan's. It counts for a step only when the workflow's own
// code may hand the step something, whatever way: in doubt it does.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { handedValues } from "./handed-values.ts"

const steps = `let target = "none"
const seen: Array<string> = [], state = { target: "none" }
const lint = CI.step("lint", function* () { target = "a step's own"; yield* (yield* CI.workspace).exec("echo " + target) })
const deploy = CI.step("deploy", function* () { yield* lint; yield* (yield* CI.workspace).exec("echo") })
const checks = CI.all([lint, deploy])
`
const handed = (t: test.TestContext, workflow: string, files: Readonly<Record<string, string>> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-handed-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  for (const [name, text] of Object.entries({ "ci.ts": `import * as CI from "effect-ci"\nimport * as Effect from "effect/Effect"\n${workflow}`, ...files })) writeFileSync(join(root, ".agents", name), text)
  return handedValues(join(root, ".agents/ci.ts"))
}

for (const [name, workflow, files] of [
  ["a choice", "export default CI.on({ MergeQueue: checks, Push: ({ branch }) => (branch === 'main' ? deploy : checks) })"],
  ["a generator", "export default CI.on({ Push: function* ({ branch }) { const main = branch === 'main'; yield* checks; if (main) { yield* deploy } } })"],
  ["a switch and an event of its own", "export default CI.on({ Push: function* (event) { switch (event.branch) { case 'main': return yield* deploy; default: yield* CI.all([lint]) } } })"],
  ["a condition", "export default CI.on({ Push: deploy.pipe(CI.when(CI.Condition.ref('refs/heads/main'))), MergeQueue: checks })"],
  ["a condition in the handler, and what the commit changed", "export default CI.on({ Push: function* () { const source = yield* CI.Source; yield* CI.when(deploy, CI.Condition.ref('refs/heads/main')); if (yield* source.changed('docs/**')) yield* checks } })"],
  ["a helper that chooses", "const releases = /^release/\nconst stepsFor = (branch: string) => releases.test(branch) || branch.startsWith('hotfix/') ? deploy : checks\nexport default CI.on({ Push: ({ branch }) => stepsFor(branch) })"],
  ["workflows", "const a = CI.workflow('a', function* () { yield* lint }), b = CI.workflow('b', checks)\nexport default CI.on({ Push: ({ branch }) => branch === 'main' ? CI.all([a, b]) : a })"],
  ["steps made from files", "import { readdirSync } from 'node:fs'\nconst tests = readdirSync('packages').map(name => CI.step(name, function* () {}))\nexport default CI.on({ Push: ({ branch }) => branch === 'main' ? CI.all(tests) : tests[0] })"],
  ["Effect's own ways to run steps", "export default CI.on({ Push: ({ branch }) => Effect.gen(function* () { if (branch) yield* Effect.all([lint, deploy], { concurrency: 2 }) }) })"],
  ["a local list", "export default CI.on({ Push: ({ branch }) => { const all = [lint]; if (branch === 'main') all.push(deploy); return CI.all(all) } })"],
  ["another file", "import { release } from './ci.steps.ts'\nimport * as more from './ci.steps.ts'\nexport default CI.on({ Push: ({ branch }) => branch === 'main' ? release : more.test })", { "ci.steps.ts": "import * as CI from 'effect-ci'\nlet n = 0\nexport const release = CI.step('release', function* () { n++ })\nexport const unused = () => { n = 2 }\nexport const test = CI.step('test', function* () {})\n" }],
] as ReadonlyArray<readonly [string, string, Readonly<Record<string, string>>?]>) test(`it only chooses: ${name}`, t => {
  assert.equal(handed(t, `${steps}${workflow}\n`, files), undefined)
})

for (const [name, workflow, files] of [
  ["a variable", "export default CI.on({ Push: function* ({ branch }) { target = branch; yield* deploy } })"],
  ["a variable, in a helper", "const prepare = (branch: string) => { target = branch }\nexport default CI.on({ Push: function* ({ branch }) { prepare(branch); yield* deploy } })"],
  ["a variable, in an Effect made elsewhere", "const prepare = Effect.sync(() => { target = 'production' })\nexport default CI.on({ Push: function* () { yield* prepare; yield* deploy }, MergeQueue: deploy })"],
  ["a variable, in Effect.fn", "export default CI.on({ Push: Effect.fn('push')(function* () { target = 'production'; yield* deploy }), MergeQueue: deploy })"],
  ["a variable, in another workflow", "const release = CI.workflow('release', function* () { target = 'production'; yield* deploy })\nexport default CI.on({ Push: release, MergeQueue: deploy })"],
  ["a list", "export default CI.on({ Push: function* ({ branch }) { seen.push(branch); yield* deploy } })"],
  ["an object", "export default CI.on({ Push: function* ({ branch }) { state.target = branch; yield* deploy } })"],
  ["an object, by another name", "export default CI.on({ Push: function* ({ branch }) { const own = state; own.target = branch; yield* deploy } })"],
  ["an object, passed to a helper", "const set = (to: { target: string }, branch: string) => { to.target = branch }\nexport default CI.on({ Push: function* ({ branch }) { set(state, branch); yield* deploy } })"],
  ["an object, by Object.assign", "export default CI.on({ Push: function* ({ branch }) { Object.assign(state, { target: branch }); yield* deploy } })"],
  ["the environment", "export default CI.on({ Push: function* ({ branch }) { process.env.TARGET = branch; yield* deploy } })"],
  ["a service", "import * as Context from 'effect/Context'\nconst Target = Context.Reference('t', { defaultValue: () => 'none' })\nexport default CI.on({ Push: ({ branch }) => deploy.pipe(Effect.provideService(Target, branch)) })"],
  ["a service, by a helper made as ci.ts loads", "import * as Context from 'effect/Context'\nconst Target = Context.Reference('t', { defaultValue: () => 'none' })\nconst to = (target: string) => deploy.pipe(Effect.provideService(Target, target))\nconst live = to('live')\nexport default CI.on({ Push: live, MergeQueue: deploy })"],
  ["a Ref", "import * as Ref from 'effect/Ref'\nconst shared = Ref.makeUnsafe('none')\nexport default CI.on({ Push: function* ({ branch }) { yield* Ref.set(shared, branch); yield* deploy } })"],
  ["another file's variable", "import { choose, test } from './ci.steps.ts'\nexport default CI.on({ Push: function* ({ branch }) { choose(branch); yield* test } })", { "ci.steps.ts": "import * as CI from 'effect-ci'\nlet where = ''\nexport function choose(branch: string) { where = branch }\nexport const test = CI.step('test', function* () { where })\n" }],
  ["another file's variable, by the file's name", "import * as steps from './ci.steps.ts'\nexport default CI.on({ Push: function* ({ branch }) { steps.choose(branch); yield* steps.test } })", { "ci.steps.ts": "import * as CI from 'effect-ci'\nlet where = ''\nexport function choose(branch: string) { where = branch }\nexport const test = CI.step('test', function* () { where })\n" }],
  ["a package's code", "import { configure } from '@acme/deploy'\nexport default CI.on({ Push: function* ({ branch }) { configure(branch); yield* deploy } })"],
  ["a package's workflow", "import { preset } from '@acme/ci'\nexport default preset(deploy)"],
  ["a file", "import { writeFileSync } from 'node:fs'\nexport default CI.on({ Push: function* ({ branch }) { writeFileSync('target.txt', branch); yield* deploy } })"],
] as ReadonlyArray<readonly [string, string, Readonly<Record<string, string>>?]>) test(`it may hand over ${name}`, t => {
  assert.notEqual(handed(t, `${steps}${workflow}\n`, files), undefined)
})
