import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { traceBinary } from "@effect-ci/ci/trace"

const ci = new URL("../../ci/src/index.ts", import.meta.url).href, bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))

/** A project that ships app.txt: `yes` runs it with an approval at hand, `again` without one, so a question stops it. */
const project = (workflow: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-approval-again-")), log = join(root, "shipped"), repository = join(root, "repository")
  const write = (files: Readonly<Record<string, string>>) => { for (const [file, text] of Object.entries(files)) writeFileSync(join(repository, file), text) }
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: repository, encoding: "utf8" })
  mkdirSync(join(repository, ".agents"), { recursive: true })
  write({ "app.txt": "one\n", "smoke.txt": "one\n", "ignored.txt": "one\n", "README.md": "one\n", ".gitignore": "ignored.txt\n.effect-ci\n", ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
    const ship = (file) => \`printf 'ship %s\\n' "$(cat \${file})" >> '${log}'\`
    ${workflow}` })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first")
  const run = (answer: Readonly<Record<string, string>>) => {
    const before = existsSync(log) ? readFileSync(log, "utf8") : ""
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text"], { cwd: repository, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: root, NO_COLOR: "1", EFFECT_CI_NO_LOCAL: "1", ...answer } })
    const output = stdout + stderr, asked = /waits for approval|approved via/.test(output)
    return { status, output, asked, shipped: (existsSync(log) ? readFileSync(log, "utf8") : "").slice(before.length) }
  }
  return { write, git, yes: () => run({ EFFECT_CI_APPROVAL: "approved" }), again: () => run({}), end: () => rmSync(root, { recursive: true, force: true }) }
}
type Project = ReturnType<typeof project>

const before = `const deploy = CI.step("deploy", function* () { yield* (yield* CI.workspace).exec(ship("app.txt")) })
  export default CI.workflow("ci", function* () { yield* CI.approval({ title: "Ship it?" }); yield* deploy })`
const inside = `const deploy = CI.step("deploy", function* () { yield* CI.approval({ title: "Ship it?" }); yield* (yield* CI.workspace).exec(ship("app.txt")) })
  export default CI.workflow("ci", function* () { yield* deploy })`
const smoke = `const deploy = CI.step("deploy", function* () { return yield* (yield* CI.workspace).exec(ship("app.txt")) })
  const smoke = CI.step("smoke", function* () { yield* (yield* deploy).exec("cat smoke.txt") })
  export default CI.workflow("ci", function* () { yield* CI.approval({ title: "Ship it?" }); yield* smoke })`
const untraced = before.replace(`ship("app.txt"))`, `ship("app.txt"), { trace: false })`)
const code = before.replace(`exec(ship("app.txt"))`, `exec(ship("app.txt") + " # " + (yield* (yield* CI.workspace).readFile("smoke.txt")))`)
const onMain = `const deploy = CI.step("deploy", function* () { yield* (yield* CI.workspace).exec(ship("app.txt")) })
  export default CI.on({ Push: function* ({ branch }) { yield* CI.approval({ title: "Ship it?" }); if (branch === "main") yield* deploy } })`

/** After a yes: what changes, and whether the next run asks. */
const cases: Readonly<Record<string, readonly [workflow: string, change: (project: Project) => unknown, asks: boolean]>> = {
  "nothing changed": [before, () => {}, false],
  "nothing changed, asked inside the step": [inside, () => {}, false],
  "an empty commit": [before, ({ git }) => git("commit", "--allow-empty", "-qm", "empty"), false],
  "a file nothing reads": [before, ({ write }) => write({ "README.md": "two\n" }), false],
  "a file nothing reads, asked inside the step": [inside, ({ write }) => write({ "README.md": "two\n" }), false],
  "what the deploy ships": [before, ({ write }) => write({ "app.txt": "two\n" }), true],
  "what the deploy ships, asked inside the step": [inside, ({ write }) => write({ "app.txt": "two\n" }), true],
  "what the deploy ships, committed": [before, ({ write, git }) => { write({ "app.txt": "two\n" }); git("commit", "-qam", "two") }, true],
  "what a later step reads": [smoke, ({ write }) => write({ "smoke.txt": "two\n" }), true],
  "what the deploy's code reads": [code, ({ write }) => write({ "smoke.txt": "two\n" }), true],
  "a file Git ignores that the deploy ships": [before.replace("app.txt", "ignored.txt"), ({ write }) => write({ "ignored.txt": "two\n" }), true],
  "an empty commit, untraced deploy": [untraced, ({ git }) => git("commit", "--allow-empty", "-qm", "empty"), false],
  "a file nobody knows about, untraced deploy": [untraced, ({ write }) => write({ "README.md": "two\n" }), true],
}
for (const [name, [workflow, change, asks]] of Object.entries(cases)) test(`after a yes, ${asks ? "asks again" : "doesn't ask again"}: ${name}`, { skip: !traceBinary() && "no tracer here" }, () => {
  const here = project(workflow)
  try {
    const first = here.yes()
    assert.deepEqual([first.status, first.asked, first.shipped], [0, true, "ship one\n"], first.output)
    change(here)
    const next = here.again()
    assert.equal(next.asked, asks, next.output)
    assert.equal(next.status === 0, !asks, next.output)
    assert.doesNotMatch(next.shipped, asks ? /ship/ : /two/)
  } finally { here.end() }
})

const skip = { skip: !traceBinary() && "no tracer here" }
test("after a yes, a deploy that failed is tried again without asking, and asks once a file changed", skip, () => {
  const here = project(before.replace(`exec(ship("app.txt"))`, `exec("test -e ok || exit 1; " + ship("app.txt"))`))
  try {
    const first = here.yes()
    assert.deepEqual([first.status === 0, first.asked], [false, true], first.output)
    const retried = here.again()
    assert.deepEqual([retried.status === 0, retried.asked], [false, false], retried.output)
    here.write({ "app.txt": "two\n", ok: "" })
    const changed = here.again()
    assert.deepEqual([changed.asked, changed.shipped], [true, ""], changed.output)
  } finally { here.end() }
})

test("a yes on a branch that ships nothing isn't one for main", skip, () => {
  const here = project(onMain)
  try {
    here.git("checkout", "-qb", "feature")
    const branch = here.yes()
    assert.deepEqual([branch.status, branch.asked, branch.shipped], [0, true, ""], branch.output)
    here.git("checkout", "-q", "main")
    const main = here.again()
    assert.deepEqual([main.asked, main.shipped], [true, ""], main.output)
  } finally { here.end() }
})

test("a yes for new contents isn't one for the old ones", skip, () => {
  const here = project(before)
  try {
    here.yes()
    here.write({ "app.txt": "two\n" })
    assert.equal(here.yes().shipped, "ship two\n")
    here.write({ "app.txt": "one\n" })
    const back = here.again()
    assert.deepEqual([back.asked, back.shipped], [true, ""], back.output)
  } finally { here.end() }
})
