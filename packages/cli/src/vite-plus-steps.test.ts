// In a Vite+ project an unchanged step starts nothing, not even `vp`: its record is made from what Vite+
// says its tasks read. A change to anything it read runs it again. The real Vite+ and tracer throughout.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
// Without CI, as on a person's machine: this repository's tests run on GitHub too.
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, CI: _ci, ...env } = localRunEnv()

const print = `import { readFileSync } from "node:fs"
for (const file of process.argv.slice(2)) console.log(readFileSync(file, "utf8").trim())
`

/** A Git checkout with Vite+ installed, whose one step runs the package script `check`. */
const project = (check: string, options: { readonly tasks?: string; readonly config?: string; readonly files?: Readonly<Record<string, string>> } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-vite-plus-steps-"))
  const write = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text) }
  const config = (tasks: string) => write("vite.config.ts", `export default { run: { tasks: {${tasks}} } }\n`)
  write("node_modules/.bin/vp", `#!/bin/sh\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`)
  chmodSync(join(root, "node_modules/.bin/vp"), 0o755)
  symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
  write("package.json", JSON.stringify({ name: "app", private: true, type: "module", scripts: { check } }))
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
  write(".gitignore", "node_modules\n.effect-ci/\nout/\n")
  if (options.config === undefined) config(options.tasks ?? "")
  else write("vite.config.ts", options.config)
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
    run: (variables: Readonly<Record<string, string>> = {}, ...flags: ReadonlyArray<string>) => {
      const result = spawnSync(process.execPath, [bin, "run", "step", "--format=text", "-v", ...flags], {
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
  assert.doesNotMatch(first.output, /not cached|--force/)
  const same = at.run()
  assert.equal(same.started, false, same.output)
  assert.equal(same.output.match(/--force/g)?.length, 1, same.output)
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

// Vite+ lists only the variables that were set. An accepted limit of a local run, where `--force` runs the step
// again: a host never uses this record (the next test).
const acceptedLocally = "accepted on this machine: a variable set for the first time isn't noticed, --force is the answer"

test("a variable a task declares, set for the first time: what the step prints is what a real run prints", { skip, todo: acceptedLocally }, () => {
  using at = project("vp run env", { tasks: `env: { command: "node env.mjs", cache: { env: ["MY_A"] } }`,
    files: { "env.mjs": `import "node:process"\nconsole.log("got", process.env.MY_A)\n` } })
  const got = (output: string) => /got (\w+)/.exec(output)?.[1]
  assert.equal(got(at.run().output), "undefined")
  const set = got(at.run({ MY_A: "1" }).output)
  assert.equal(set, got(at.run({ MY_A: "1" }, "--force").output))
})

test("a variable with the project's envPrefix, set for the first time: the bundle is what a real build makes", { skip, todo: acceptedLocally }, () => {
  using at = project("vp build", { config: `export default { envPrefix: "APP_", build: { minify: false } }\n`, files: {
    "index.html": `<script type="module" src="/main.js"></script>\n`,
    "main.js": `console.log("url", import.meta.env.APP_URL)\n`,
    ".gitignore": "node_modules\n.effect-ci/\ndist/\n",
  } })
  const bundle = () => readdirSync(join(at.root, "dist/assets")).map(file => readFileSync(join(at.root, "dist/assets", file), "utf8")).join()
  at.run()
  assert.doesNotMatch(bundle(), /set-later/)
  at.run({ APP_URL: "https://set-later" })
  const kept = bundle()
  at.run({ APP_URL: "https://set-later" }, "--force")
  assert.equal(kept, bundle())
})

test("inside a host's trace a Vite+ step uses no record of its own, not even one that is there: a variable set for the first time counts", { skip }, () => {
  using at = project("vp run env", { tasks: `env: { command: "node env.mjs", cache: { env: ["MY_A"] } }`,
    files: { "env.mjs": `import "node:process"\nconsole.log("got", process.env.MY_A)\n` } })
  assert.match(at.run().output, /got undefined/)
  assert.equal(at.run().started, false)
  // As a check's Container starts it.
  const host = (variables: Readonly<Record<string, string>>) => {
    const { status, stdout, stderr } = spawnSync(traceBinary()!, [join(at.root, ".effect-ci/host-trace.json"), process.execPath, bin, "run", "step", "--format=text", "-v"], {
      cwd: at.root, encoding: "utf8", timeout: 120_000,
      env: { ...env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", ...variables, EFFECT_CI_TRACED: "1" },
    })
    assert.equal(status, 0, stdout + stderr)
    return stdout + stderr
  }
  for (const [variables, printed] of [[{}, /got undefined/], [{ MY_A: "1" }, /got 1/], [{ MY_A: "2" }, /got 2/]] as const) {
    const output = host(variables)
    assert.match(output, /▸ step/, output)
    assert.match(output, printed)
  }
})

// `prisma generate` by its older default, in a flat node_modules and in pnpm's.
for (const client of ["node_modules/.prisma/client", "node_modules/.pnpm/@prisma+client@6.0.0/node_modules/.prisma/client"])
  test(`what a task generates in ${client} is an output: compared, and put back`, { skip }, () => {
    using at = project("node generate.mjs", { files: { "generate.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("${client}", { recursive: true })
writeFileSync("${client}/index.js", readFileSync("src/a.txt", "utf8"))\n` } })
    const generated = () => readFileSync(join(at.root, client, "index.js"), "utf8")
    assert.doesNotMatch(at.run().output, /not cached/)
    const same = at.run()
    assert.equal(same.started, false, same.output)
    at.remove(client)
    at.run()
    assert.equal(generated(), "a1\n", "a fresh node_modules")
    // Another branch and back: the source is as the first run read it, the client isn't.
    at.write("src/a.txt", "a2\n")
    at.run()
    assert.equal(generated(), "a2\n")
    at.write("src/a.txt", "a1\n")
    at.run()
    assert.equal(generated(), "a1\n", "back on the first branch")
    const again = at.run()
    assert.equal(again.started, false, again.output)
  })

test("a task that makes a link runs every time: Vite+ puts the link back", { skip }, () => {
  using at = project("node link.mjs", { files: { "link.mjs": `import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
mkdirSync("out")
writeFileSync("out/v1.txt", readFileSync("src/a.txt", "utf8"))
symlinkSync("v1.txt", "out/latest.txt")\n` } })
  assert.match(at.run().output, /not cached: a task makes the link 'out\/latest\.txt'/)
  at.remove("out")
  assert.equal(at.run().started, true)
  assert.equal(readFileSync(join(at.root, "out/latest.txt"), "utf8"), "a1\n")
})

test("a task that writes a package into node_modules installs: it runs every time", { skip }, () => {
  using at = project("node install.mjs", { files: { "install.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("node_modules/one", { recursive: true })
writeFileSync("node_modules/one/index.js", readFileSync("src/a.txt", "utf8"))\n` } })
  assert.match(at.run().output, /not cached: a task installs/)
  assert.equal(at.run().started, true)
})

test("in a CI outside a host a Vite+ step runs every time, also after a pass on this machine", { skip }, () => {
  using at = project("vp run env", { tasks: `env: { command: "node env.mjs", cache: { env: ["MY_A"] } }`,
    files: { "env.mjs": `import "node:process"\nconsole.log("got", process.env.MY_A)\n` } })
  assert.match(at.run().output, /got undefined/)
  for (const [variables, printed] of [[{}, /got undefined/], [{ MY_A: "1" }, /got 1/]] as const) {
    const run = at.run({ CI: "true", ...variables })
    assert.equal(run.started, true, run.output)
    assert.match(run.output, printed)
  }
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
