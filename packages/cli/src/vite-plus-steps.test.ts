// In a Vite+ project an unchanged step starts nothing, not even `vp`: its record is made from what Vite+
// says its tasks read. A change to anything it read runs it again. The real Vite+ and tracer throughout.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { traceBinary } from "@effect-ci/ci/trace"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))
const skip = !traceBinary() && "no effect-ci-trace for this platform"
// Vite+'s remote cache (the Effect CI host sets one) would outlive a test's folder.
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, ...env } = localRunEnv()

const print = `import { readFileSync } from "node:fs"
for (const file of process.argv.slice(2)) console.log(readFileSync(file, "utf8").trim())
`

/** A Git checkout with Vite+ installed, whose one step runs the package script `check`. */
const project = (check: string, options: { readonly tasks?: string; readonly files?: Readonly<Record<string, string>> } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-vite-plus-steps-"))
  const write = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text) }
  const config = (tasks: string) => write("vite.config.ts", `export default { run: { tasks: {${tasks}} } }\n`)
  write("node_modules/.bin/vp", `#!/bin/sh\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`)
  chmodSync(join(root, "node_modules/.bin/vp"), 0o755)
  symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
  write("package.json", JSON.stringify({ name: "app", private: true, type: "module", scripts: { check } }))
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
  write(".gitignore", "node_modules\n.effect-ci/\nout/\n")
  config(options.tasks ?? "")
  write("print.mjs", print)
  write("src/a.txt", "a1\n")
  write("src/b.txt", "b1\n")
  for (const [path, text] of Object.entries(options.files ?? {})) write(path, text)
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}
export const step = CI.step("step", function* () { yield* (yield* (yield* CI.Source).checkout()).exec("pnpm run check") })
export default CI.on({ Push: () => step })
`)
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=ci@example.com", "-c", "user.name=CI", ...args], { cwd: root })
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-qm", "one")
  return {
    root, write, config,
    remove: (path: string) => rmSync(join(root, path), { recursive: true }),
    exists: (path: string) => existsSync(join(root, path)),
    /** Runs the step: whether its command started, and what was printed. */
    run: (variables: Readonly<Record<string, string>> = {}) => {
      const result = spawnSync(process.execPath, [bin, "run", "step", "--format=text", "-v"], {
        cwd: root, encoding: "utf8", timeout: 120_000,
        env: { ...env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", EFFECT_CI_TRACED: "", FSPY: "", ...variables },
      })
      const output = result.stdout + result.stderr
      assert.equal(result.status, 0, output)
      return { started: /▸ step/.test(output), output }
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("an unchanged Vite+ step starts nothing; each thing it read runs it again", { skip }, () => {
  using at = project("node print.mjs src/a.txt && node list.mjs", { files: { "list.mjs": `import { readdirSync } from "node:fs"
console.log("listed " + readdirSync("src").join())\n` } })
  const first = at.run()
  assert.equal(first.started, true)
  assert.doesNotMatch(first.output, /not cached/)
  const same = at.run()
  assert.equal(same.started, false, same.output)
  assert.match(same.output, /a1/, "it prints what the run printed")
  assert.match(same.output, /listed a\.txt,b\.txt/)
  const reruns = (what: string) => {
    const output = at.run()
    assert.equal(output.started, true, `${what}\n${output.output}`)
    const again = at.run()
    assert.equal(again.started, false, `${what}, then nothing\n${again.output}`)
    return output.output
  }
  at.write("src/a.txt", "a2\n")
  assert.match(reruns("a file a task read"), /a2/)
  at.write("src/c.txt", "c\n")
  assert.match(reruns("a new file in a folder a task listed"), /listed a\.txt,b\.txt,c\.txt/)
  at.config("other: { command: 'true' }")
  reruns("Vite+'s config")
  at.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nsettings: {}\n")
  reruns("the lockfile")
  at.write("package.json", JSON.stringify({ name: "app", private: true, type: "module", scripts: { check: "node print.mjs src/b.txt" } }))
  assert.match(reruns("the script itself"), /b1/)
  at.write("src/a.txt", "a3\n")
  assert.equal(at.run().started, false, "a file no task reads any more")
})

test("a reused Vite+ step puts back what its tasks wrote", { skip }, () => {
  using at = project("node build.mjs", { files: { "build.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("out", { recursive: true })
writeFileSync("out/a.txt", readFileSync("src/a.txt", "utf8"))\n` } })
  at.run()
  at.remove("out")
  const again = at.run()
  assert.equal(again.started, false, again.output)
  assert.ok(at.exists("out/a.txt"))
})

test("a variable a task declares is an input; a pattern of names is never recorded", { skip }, () => {
  const env = `import "node:process"\nconsole.log("got", process.env.MY_A, process.env.MY_B)\n`
  {
    using at = project("vp run env", { tasks: `env: { command: "node env.mjs", cache: { env: ["MY_A"] } }`, files: { "env.mjs": env } })
    assert.match(at.run({ MY_A: "1" }).output, /got 1/)
    assert.equal(at.run({ MY_A: "1" }).started, false)
    const changed = at.run({ MY_A: "2" })
    assert.match(changed.output, /\$MY_A' changed/)
    assert.match(changed.output, /got 2/)
  }
  using at = project("vp run env", { tasks: `env: { command: "node env.mjs", cache: { env: ["MY_*"] } }`, files: { "env.mjs": env } })
  assert.match(at.run({ MY_A: "1" }).output, /not cached: a task may use every variable named MY_\*/)
  // Vite+ doesn't list the variables that weren't set, so nothing would say that MY_B counts.
  assert.match(at.run({ MY_A: "1", MY_B: "2" }).output, /got 1 2/)
})

test("a step with a task Vite+ doesn't cache runs every time", { skip }, () => {
  using at = project("vp run off", { tasks: `off: { command: "node print.mjs src/a.txt", cache: false }` })
  assert.match(at.run().output, /not cached: Vite\+ doesn't cache/)
  assert.equal(at.run().started, true)
})

// Known gap, shared with Vite+: its tasks don't record files outside the workspace, so Vite+ itself replays
// its old result when one changes. If this starts to fail, Vite+ sees them: turn it around.
test("a file outside the workspace that a Vite+ task reads isn't seen", { skip }, () => {
  const outside = mkdtempSync(join(tmpdir(), "effect-ci-outside-"))
  try {
    writeFileSync(join(outside, "x.txt"), "x1\n")
    using at = project(`node print.mjs ${join(outside, "x.txt")}`)
    at.run()
    writeFileSync(join(outside, "x.txt"), "x2\n")
    const after = at.run()
    assert.equal(after.started, false)
    assert.match(after.output, /x1/)
  } finally { rmSync(outside, { recursive: true, force: true }) }
})
