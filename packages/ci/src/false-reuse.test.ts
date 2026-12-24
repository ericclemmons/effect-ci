// A step is reused only while everything it depended on is unchanged. Each test runs a real step
// with the real tracer, changes one input, and expects the step to run again.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { localRunEnv } from "./local-run-env.test-support.ts"
import { traceBinary } from "./trace.ts"

const ci = fileURLToPath(new URL("index.ts", import.meta.url))
const cli = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url))
const skip = !traceBinary() && "no effect-ci-trace for this platform"

/** A Git checkout whose one step runs `commands`; `js` stands for someone's edit between two of them. */
const project = (commands: ReadonlyArray<string | { readonly js: string }>, files: Readonly<Record<string, string>>, folder = "") => {
  const temporary = mkdtempSync(join(tmpdir(), "effect-ci-false-reuse-")), root = join(temporary, folder)
  mkdirSync(root, { recursive: true })
  const write = (path: string, text: string) => writeFileSync(join(root, path), text)
  mkdirSync(join(root, ".agents"))
  write("package.json", '{"name":"false-reuse","type":"module"}')
  write(".gitignore", "dist/\n")
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}
import { writeFileSync } from "node:fs"
export const step = CI.step("step", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  ${commands.map(command => typeof command === "object" ? command.js : `yield* workspace.exec(${JSON.stringify(command)})`).join("\n  ")}
})
export default CI.on({ Push: () => step })
`)
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, ".."), { recursive: true }); write(path, text) }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("config", "user.email", "ci@example.com")
  git("config", "user.name", "CI")
  git("add", "-A")
  git("commit", "-qm", "one")
  return {
    root, write, git,
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    exists: (path: string) => existsSync(join(root, path)),
    remove: (path: string) => rmSync(join(root, path), { recursive: true }),
    /** Runs the step: whether it was reused, and what it printed. */
    run: (env: Readonly<Record<string, string>> = {}) => {
      const result = spawnSync(process.execPath, [cli, "run", "step", "--format=text", "-v"], {
        cwd: root, encoding: "utf8", env: { ...localRunEnv(), AI_AGENT: "", EFFECT_CI_REMOTE_URL: "", ...env },
      })
      const output = result.stdout + result.stderr
      assert.equal(result.status, 0, output)
      return { reused: /^⚡ step {2}reused$/m.test(output), output }
    },
    [Symbol.dispose]: () => rmSync(temporary, { recursive: true, force: true }),
  }
}

/** macOS hides its own git from the tracer (see the last test): the Git cases need another one. */
const git = process.platform !== "darwin" ? "git" : ["/opt/homebrew/bin/git", "/usr/local/bin/git"].find(existsSync)
const skipGit = skip || (!git && "macOS hides /usr/bin/git from the tracer; brew install git")

const node = (source: string) => `node -e "const f=require('fs');${source}"`
const upper = node("f.writeFileSync('own.txt',f.readFileSync('own.txt','utf8').toUpperCase())")

test("a file the step rewrites is its input: an edit runs the step again and is never overwritten", { skip }, () => {
  using at = project([upper], { "own.txt": "one\n" })
  assert.equal(at.run().reused, false)
  assert.equal(at.read("own.txt"), "ONE\n")
  // The step never ran on what it left, so it runs once more. That changed nothing: now it's reused.
  assert.equal(at.run().reused, false)
  assert.equal(at.run().reused, true)
  at.write("own.txt", "one\n")
  assert.equal(at.run().reused, false)
  at.write("own.txt", "two\n")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("own.txt"), "TWO\n", "the edit was formatted, not replaced by the old output")
})

// A letter JSON has no short form for, one of Rust's own escapes, and what a line or a quote ends elsewhere.
const oddNames = ["it's.txt", "it's here/plain.txt", "cafe\u0301.txt", "caf\u00e9.txt", "a\nb.txt", "a\u0001b.txt", "a\u200bb.txt", 'say "hi".txt', "a\\'b.txt", "$(x) `y`.txt"]
for (const [index, name] of oddNames.entries()) test(`a file named ${JSON.stringify(name)} is an input, and an output that comes back`, { skip }, () => {
  using at = project(["node step.mjs"], { [name]: "one", "step.mjs": `import fs from "node:fs"
fs.mkdirSync("dist", { recursive: true })
fs.writeFileSync("dist/" + ${JSON.stringify(name.split("/").at(-1))}, fs.readFileSync(${JSON.stringify(name)}))\n` })
  const output = `dist/${name.split("/").at(-1)}`
  assert.equal(at.run().reused, false)
  at.remove("dist")
  assert.equal(at.run().reused, true)
  assert.equal(at.read(output), "one", "a reused step brings its output back")
  at.write(name, "two")
  const { reused, output: said } = at.run()
  assert.equal(reused, false, `${index}: ${said}`)
  assert.equal(at.read(output), "two")
})

test("in a folder with an apostrophe in its name, a changed file runs the step again", { skip }, () => {
  using at = project(["cat plain.txt"], { "plain.txt": "one" }, "it's mine")
  assert.equal(at.run().reused, false)
  assert.equal(at.run().reused, true)
  at.write("plain.txt", "two")
  assert.equal(at.run().reused, false)
})

test("a step that reads a file whose name isn't UTF-8 runs every time, and says why", { skip: skip || (process.platform !== "linux" && "macOS has no such names") }, () => {
  using at = project(["cat caf*.txt"], { "plain.txt": "one" })
  writeFileSync(Buffer.concat([Buffer.from(`${at.root}/caf`), Buffer.from([0xe9]), Buffer.from(".txt")]), "one")
  assert.equal(at.run().reused, false)
  const { reused, output } = at.run()
  assert.equal(reused, false)
  assert.match(output, /not cached: it used a file whose name isn't UTF-8/)
})

test("a file the step appends to is its input", { skip }, () => {
  using at = project(["cat in.txt >> log.txt"], { "in.txt": "in\n", "log.txt": "" })
  at.run()
  assert.equal(at.read("log.txt"), "in\n")
  assert.equal(at.run().reused, false, "running it again appends again")
  assert.equal(at.read("log.txt"), "in\nin\n")
  at.write("log.txt", "mine\n")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("log.txt"), "mine\nin\n")
})

test("a later command's rewrite of a file an earlier one wrote is not an input, but the file's first state is", { skip }, () => {
  using at = project(["cat in.txt > own.txt", upper], { "in.txt": "in\n" })
  at.run()
  assert.equal(at.run().reused, true)
  // It wasn't there before the step, so a fresh checkout reuses the step and gets it back.
  at.remove("own.txt")
  assert.equal(at.run().reused, true)
  assert.equal(at.read("own.txt"), "IN\n")
  at.write("own.txt", "mine\n")
  assert.equal(at.run().reused, false)
})

test("without Git, what is past the 256 MB read before a command is still an input: a change runs the step again", { skip }, () => {
  using at = project([node("f.writeFileSync('out.txt',f.readFileSync('in.txt','utf8'))"), upper], { "in.txt": "one\n", "own.txt": "one\n" })
  rmSync(join(at.root, ".git"), { recursive: true })
  // Takes no disk, and more to read than the limit; found before the files the step reads.
  at.write("a.bin", "")
  truncateSync(join(at.root, "a.bin"), 300 * 1024 * 1024)
  at.run()
  for (const [path, text] of [["in.txt", "two\n"], ["own.txt", "mine\n"], ["in.txt", "three\n"]] as const) {
    at.write(path, text)
    const { reused, output } = at.run()
    assert.equal(reused, false)
    // Which file it names depends on which ones the limit left unread: those never match.
    assert.match(output, /cache miss, '(in|own|out)\.txt' changed/)
  }
  assert.equal(at.read("out.txt"), "three\n")
  assert.equal(at.read("own.txt"), "MINE\n", "the edit was formatted, not replaced by the old output")
})

test("a rewritten file that was there before the step and is gone now runs the step again", { skip }, () => {
  using at = project([node("f.writeFileSync('own.txt',f.readFileSync('in.txt','utf8')+(f.existsSync('own.txt')?'old':'new'))")],
    { "in.txt": "in ", "own.txt": "x" })
  at.run()
  assert.equal(at.read("own.txt"), "in old")
  at.remove("own.txt")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("own.txt"), "in new")
})

test("an input edited while the step runs doesn't stand for the old result", { skip }, () => {
  // The edit lands after the step read the file, as a person's save would (not one of its own writes).
  using at = project([node("console.log('saw '+f.readFileSync('in.txt','utf8'));f.writeFileSync('seen','');while(!f.existsSync('go'));") ], { "in.txt": "one" })
  const editor = spawnSync("sh", ["-c", `(until [ -e seen ]; do sleep 0.1; done; sleep 0.2; printf two > in.txt; sleep 0.2; touch go) >/dev/null 2>&1 &`], { cwd: at.root })
  assert.equal(editor.status, 0)
  assert.match(at.run().output, /saw one/)
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /saw two/)
})

test("a step that reads the commit runs again on a new one; one that only finds the repository doesn't", { skip: skipGit }, () => {
  using at = project([`cat in.txt && ${git} log -1 --format=HEAD=%s`], { "in.txt": "in\n" })
  at.run()
  assert.equal(at.run().reused, true)
  at.write("other.txt", "x")
  at.git("add", "-A")
  // `git ls-files` and `git log` read different data: staging alone doesn't move the commit.
  at.git("commit", "-qm", "two")
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /HEAD=two/)
  using root = project([`cat in.txt && ${git} rev-parse --show-toplevel`], { "in.txt": "in\n" })
  root.run()
  root.git("commit", "-q", "--allow-empty", "-m", "two")
  assert.equal(root.run().reused, true)
})

test("a step that lists Git's index runs again when a file is staged", { skip: skipGit }, () => {
  using at = project([`cat in.txt && ${git} ls-files`], { "in.txt": "in\n" })
  at.run()
  assert.equal(at.run().reused, true)
  at.write("new.txt", "x")
  at.git("add", "new.txt")
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /new\.txt/)
})

test("a step that changes Git's refs runs every time, and says why", { skip: skipGit }, () => {
  using at = project([`cat in.txt && ${git} tag -f built`], { "in.txt": "in\n" })
  assert.match(at.run().output, /not cached: it changes Git's '\.git\//)
  at.git("tag", "-d", "built")
  assert.equal(at.run().reused, false)
  assert.equal(at.git("tag"), "built")
})

test("a step that moves Git's data, reads the commit there and moves it back runs every time, and says why", { skip }, () => {
  using at = project(["cat in.txt && mv .git moved && cat moved/logs/HEAD && mv moved .git"], { "in.txt": "in\n" })
  assert.match(at.run().output, /not cached: it moves Git's data/)
  at.git("commit", "-q", "--allow-empty", "-m", "two")
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /commit: two/)
})

test("a file outside the checkout is an input", { skip }, () => {
  const outside = mkdtempSync(join(tmpdir(), "effect-ci-outside-"))
  try {
    writeFileSync(join(outside, "config"), "one\n")
    using at = project([`cat in.txt ${join(outside, "config")}`], { "in.txt": "in\n" })
    at.run()
    assert.equal(at.run().reused, true)
    writeFileSync(join(outside, "config"), "two\n")
    const second = at.run()
    assert.equal(second.reused, false)
    assert.match(second.output, /config' changed/)
  } finally { rmSync(outside, { recursive: true, force: true }) }
})

test("Node's compile cache is no input; the source it holds is", { skip }, () => {
  const cache = mkdtempSync(join(tmpdir(), "effect-ci-compile-cache-"))
  try {
    using at = project(["node main.mjs"], { "main.mjs": "import './part.mjs'\n", "part.mjs": "console.log('one')\n" })
    assert.doesNotMatch(at.run({ NODE_COMPILE_CACHE: cache }).output, /not cached/)
    assert.ok(readdirSync(cache).length, "Node wrote its cache")
    assert.equal(at.run({ NODE_COMPILE_CACHE: cache }).reused, true)
    at.write("part.mjs", "console.log('two')\n")
    const second = at.run({ NODE_COMPILE_CACHE: cache })
    assert.equal(second.reused, false)
    assert.match(second.output, /two/)
  } finally { rmSync(cache, { recursive: true, force: true }) }
})

test("Vite+'s node in another folder is no change; another version for this project is", { skip }, () => {
  const home = mkdtempSync(join(tmpdir(), "effect-ci-vite-plus-")), cache = join(home, "cache/resolve_cache.json")
  try {
    mkdirSync(join(home, "cache"))
    writeFileSync(join(home, "config.json"), "24")
    writeFileSync(cache, JSON.stringify({ entries: { "/elsewhere": { version: "22.0.0" } } }))
    const pick = (folder: string, version: string) => {
      const kept = JSON.parse(readFileSync(cache, "utf8"))
      kept.entries[folder] = { version, resolved_at: Date.now() }
      writeFileSync(cache, JSON.stringify(kept))
    }
    // As Vite+'s `node` does: it reads its settings and what it picked before, and adds a folder it doesn't know.
    using at = project([`${process.execPath} shim.mjs`], { "shim.mjs": `import { readFileSync, writeFileSync } from "node:fs"
      const { VP_HOME } = process.env, cache = VP_HOME + "/cache/resolve_cache.json"
      readFileSync(VP_HOME + "/config.json")
      const kept = JSON.parse(readFileSync(cache, "utf8"))
      if (!kept.entries[process.cwd()]) { kept.entries[process.cwd()] = { version: "24.1.0" }; writeFileSync(cache, JSON.stringify(kept)) }` })
    const run = () => at.run({ VP_HOME: home })
    assert.doesNotMatch(run().output, /not cached/)
    const folder = Object.keys(JSON.parse(readFileSync(cache, "utf8")).entries).find(name => name !== "/elsewhere")!
    assert.equal(run().reused, true)
    pick("/another", "22.0.0")
    pick(`${folder}/packages/a`, "24.1.0")
    assert.equal(run().reused, true)
    // `.node-version` says 24, and 24 is a newer one now.
    pick(folder, "24.2.0")
    pick(`${folder}/packages/a`, "24.2.0")
    const newer = run()
    assert.equal(newer.reused, false)
    assert.match(newer.output, /resolve_cache\.json' changed/)
    assert.equal(run().reused, true)
    // The default for every project that names no version.
    writeFileSync(join(home, "config.json"), "26")
    assert.equal(run().reused, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test("npm's own logs are no input; another file beside its cache is", { skip }, () => {
  const cache = mkdtempSync(join(tmpdir(), "effect-ci-npm-cache-"))
  const other = mkdtempSync(join(tmpdir(), "effect-ci-outside-"))
  try {
    writeFileSync(join(other, "2026.log"), "one\n")
    using at = project(["npm run list"], {})
    at.write("package.json", JSON.stringify({ name: "npm-logs", type: "module", scripts: { list: `ls ${other}` } }))
    assert.doesNotMatch(at.run({ npm_config_cache: cache }).output, /not cached/)
    assert.ok(readdirSync(join(cache, "_logs")).length, "npm wrote its log")
    execFileSync("npm", ["root"], { env: { ...process.env, npm_config_cache: cache } })
    assert.equal(at.run({ npm_config_cache: cache }).reused, true)
    // With more than ten logs npm looks at the oldest ones to delete them. It may end first: the next npm deletes the rest.
    const old = Array.from({ length: 12 }, (_, i) => join(cache, "_logs", `2026-01-01T00_00_${10 + i}_000Z-debug-0.log`))
    for (const path of old) writeFileSync(path, "old\n")
    at.write("package.json", JSON.stringify({ name: "npm-logs", type: "module", scripts: { list: `ls  ${other}` } }))
    assert.equal(at.run({ npm_config_cache: cache }).reused, false)
    assert.equal(existsSync(old[0]!), false, "npm deleted its oldest log")
    writeFileSync(old[0]!, "old\n")
    const kept = at.run({ npm_config_cache: cache })
    assert.equal(kept.reused, true, kept.output)
    // A step that reads such a log and never runs npm depends on it.
    using reader = project([`cat in.txt ${old[11]}`], { "in.txt": "in\n" })
    reader.run({ npm_config_cache: cache })
    assert.equal(reader.run({ npm_config_cache: cache }).reused, true)
    writeFileSync(old[11]!, "new\n")
    assert.equal(reader.run({ npm_config_cache: cache }).reused, false)
    writeFileSync(join(other, "2027.log"), "two\n")
    const second = at.run({ npm_config_cache: cache })
    assert.equal(second.reused, false)
    assert.match(second.output, /2027\.log/)
    assert.equal(at.run({ npm_config_cache: cache }).reused, true)
  } finally { for (const folder of [cache, other]) rmSync(folder, { recursive: true, force: true }) }
})

test("a file outside the checkout that is only named like a tool's cache is an input", { skip }, () => {
  const outside = mkdtempSync(join(tmpdir(), "effect-ci-outside-"))
  try {
    for (const name of ["v2.0.1-linux-1a2b3c4d/1.json", "vp_run-1/schema_0123456789abcdef.json", "_logs/2026-12-21T22_39_16_738Z-debug-0.log"]) {
      const path = join(outside, name)
      mkdirSync(join(path, ".."), { recursive: true })
      writeFileSync(path, "one\n")
      using at = project([`cat in.txt ${path}`], { "in.txt": "in\n" })
      at.run()
      assert.equal(at.run().reused, true, name)
      writeFileSync(path, "two\n")
      assert.equal(at.run().reused, false, name)
    }
  } finally { rmSync(outside, { recursive: true, force: true }) }
})

test("a folder the step lists is an input, even the root or one it writes into", { skip }, () => {
  using at = project(["ls *.md > list.txt"], { "a.md": "" })
  at.run()
  assert.equal(at.read("list.txt"), "a.md\n")
  assert.equal(at.run().reused, true)
  at.write("b.md", "")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("list.txt"), "a.md\nb.md\n")
  // Its own output there is not a change: a fresh checkout has no list.txt and reuses the step.
  at.git("add", "*.md")
  at.git("commit", "-qm", "b")
  at.remove("list.txt")
  at.run()
  at.remove("list.txt")
  assert.equal(at.run().reused, true)
  assert.equal(at.read("list.txt"), "a.md\nb.md\n")
})

test("a file Git tracks is an input even under node_modules", { skip }, () => {
  const fixture = "test/fixtures/node_modules/dep/index.js"
  using at = project([`cat in.txt ${fixture} > out.txt`], { "in.txt": "in\n", "package-lock.json": "{}", [fixture]: "one\n" })
  at.run()
  assert.equal(at.run().reused, true)
  at.write(fixture, "two\n")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("out.txt"), "in\ntwo\n")
})

test("whether a file can be executed is an input", { skip }, () => {
  using at = project(["cat tool.sh && if [ -x tool.sh ]; then echo yes; else echo no; fi"], { "tool.sh": "x\n" })
  assert.match(at.run().output, /\bno\b/)
  assert.equal(at.run().reused, true)
  chmodSync(join(at.root, "tool.sh"), 0o755)
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /\byes\b/)
})

test("making a folder that is already there doesn't hide the files read in it", { skip }, () => {
  using at = project(["mkdir -p src && cat src/in.txt"], { "x.txt": "" })
  mkdirSync(join(at.root, "src"))
  at.write("src/in.txt", "one\n")
  at.run()
  at.write("src/in.txt", "two\n")
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /two/)
})

test("a step that ran a program macOS hides is reused while nothing at all changed, and by nothing less", { skip: skip || (process.platform !== "darwin" && "macOS only") }, () => {
  using at = project(["/usr/bin/grep -r x . --exclude-dir=.git --exclude-dir=.effect-ci --exclude-dir=node_modules"], { "in.txt": "x1\n", "docs/readme.md": "x\n" })
  mkdirSync(join(at.root, "dist"))
  mkdirSync(join(at.root, "node_modules/lib"), { recursive: true })
  at.write("node_modules/lib/index.js", "1")
  at.write(".gitignore", "dist/\nnode_modules/\n.env\n.effect-ci/\n")
  const reruns = (what: string, change: () => void) => {
    change()
    const next = at.run()
    assert.equal(next.reused, false, `${what}\n${next.output}`)
    const again = at.run()
    assert.equal(again.reused, true, `${what}, then nothing\n${again.output}`)
    return next.output
  }
  assert.match(reruns("its first run", () => {}), /x1/)
  const edited = reruns("a file", () => at.write("in.txt", "x2\n"))
  assert.match(edited, /cache miss, 'the checkout' changed/)
  assert.match(edited, /x2/)
  reruns("an untracked file", () => at.write("new.txt", "x\n"))
  reruns("a file Git ignores", () => at.write(".env", "A=1\n"))
  reruns("a file Git ignores, edited", () => at.write(".env", "A=2\n"))
  reruns("an ignored folder", () => at.write("dist/out.js", "1"))
  reruns("an empty folder", () => mkdirSync(join(at.root, "empty")))
  reruns("a removed file", () => at.remove("new.txt"))
  reruns("an installed package", () => at.write("node_modules/lib/index.js", "2"))
  reruns("the index", () => at.git("add", "-A"))
  reruns("a commit", () => at.git("commit", "-qm", "two"))
  reruns("an empty commit", () => at.git("commit", "-qm", "three", "--allow-empty"))
  reruns("a tag", () => at.git("tag", "v1"))
  // A program on PATH: another one, not the same one written anew.
  mkdirSync(join(at.root, "node_modules/.cache"), { recursive: true })
  const bin = join(at.root, "node_modules/.cache"), PATH = `${bin}:${process.env.PATH}`
  at.write("node_modules/.cache/tool", "1")
  at.run({ PATH })
  assert.equal(at.run({ PATH }).reused, true)
  at.write("node_modules/.cache/tool", "1")
  assert.equal(at.run({ PATH }).reused, true)
  at.write("node_modules/.cache/tool", "2.0")
  assert.equal(at.run({ PATH }).reused, false)
})

test("a step that ran a program macOS hides isn't reused after a run that changed the checkout, and says why", { skip: skip || (process.platform !== "darwin" && "macOS only") }, () => {
  // Nothing tells that `awk` wrote it, so it may as well be someone's edit.
  using at = project(["/usr/bin/awk '{ print > \"out.txt\" }' in.txt"], { "in.txt": "one\n" })
  assert.match(at.run().output, /not cached: it ran awk, whose reads macOS hides, and 'out\.txt' changed while it ran/)
  // The next run leaves it as it is.
  assert.equal(at.run().reused, false)
  const third = at.run()
  assert.equal(third.reused, true, third.output)
  at.write("out.txt", "mine\n")
  assert.equal(at.run().reused, false)
  assert.equal(at.read("out.txt"), "one\n")
  // Two of them, with a change in between: no one checkout stands for the step.
  using two = project(["/usr/bin/grep x in.txt", { js: "writeFileSync('in.txt', 'x2')" }, "/usr/bin/grep x in.txt"], { "in.txt": "x1" })
  two.run()
  two.write("in.txt", "x1")
  assert.equal(two.run().reused, false)
  // Changed by the step's code after its last command.
  using last = project(["/usr/bin/grep x in.txt", { js: "process.getBuiltinModule('node:fs').writeFileSync('in.txt', 'x2')" }], { "in.txt": "x1" })
  assert.match(last.run().output, /step: not cached: 'the checkout' changed while it ran/)
})

test("a start of a hidden program that fails doesn't vouch for the next one", { skip: skip || (process.platform !== "darwin" && "macOS only") }, () => {
  const grep = `const s=require('child_process').spawnSync,run=cwd=>s('/usr/bin/grep',['x','other.txt'],{cwd,stdio:'inherit'})`
  // Its folder isn't there.
  using at = project([`node -e "${grep};run('/nope');run('.')"`], { "other.txt": "x1\n" })
  at.run()
  at.write("other.txt", "x2\n")
  assert.match(at.run().output, /x2/)
  // One that never starts reads nothing.
  using never = project([`cat other.txt && node -e "${grep};run('/nope')"`], { "other.txt": "x1\n" })
  never.run()
  const again = never.run()
  assert.equal(again.reused, true, again.output)
})

/** A small program of someone else's, to sign: pnpm keeps it for the workspace. */
const esbuild = fileURLToPath(new URL(`../../../node_modules/.pnpm/node_modules/@esbuild/${process.platform}-${process.arch}/bin/esbuild`, import.meta.url))

test("a program macOS keeps the tracer out of is reused only for the same checkout: it is known from the run, not from its name", { skip: skip || (process.platform !== "darwin" && "macOS only") || (!existsSync(esbuild) && "no esbuild here") }, () => {
  const signed = (...options: string[]) => {
    const at = project(["./tool in.js"], { "in.js": "one()\n", "other.js": "one()\n" })
    copyFileSync(esbuild, join(at.root, "tool"))
    execFileSync("codesign", ["--force", "--sign", "-", ...options, join(at.root, "tool")], { stdio: "ignore" })
    return at
  }
  {
    using at = signed()
    at.run()
    // Not whether it is reused: esbuild lists every folder above the project, where other tests make theirs.
    const steps = join(at.root, ".effect-ci/cache/node_modules/steps")
    const read = readdirSync(steps).flatMap(name => { const text = readFileSync(join(steps, name), "utf8"); return text ? Object.keys(JSON.parse(text).files) : [] })
    assert.ok(read.includes("in.js") && !read.includes("the checkout") && !read.includes("other.js"), read.join())
  }
  // As Turborepo's is.
  using at = signed("--options", "runtime")
  at.run()
  assert.equal(at.run().reused, true)
  at.write("other.js", "two()\n")
  assert.equal(at.run().reused, false, "it may have read other.js")
  at.write("in.js", "two()\n")
  const second = at.run()
  assert.equal(second.reused, false)
  assert.match(second.output, /two\(\)/)
})

test("a command that makes a folder that was there owns only what it changed in it", { skip }, () => {
  using at = project(["mkdir -p app/out && cat app/in.txt > app/out/a.txt && cp app/in.txt app/out/b.txt"], { "app/in.txt": "in\n", "app/other.txt": "1\n", "app/out/b.txt": "in\n" })
  at.run()
  at.write("app/other.txt", "2\n")
  const edited = at.run()
  assert.equal(edited.reused, true, edited.output)
  assert.equal(at.read("app/other.txt"), "2\n")
  // What it wrote again, with the same text as before, is still its output.
  at.remove("app/out")
  at.run()
  assert.equal(at.read("app/out/a.txt") + at.read("app/out/b.txt"), "in\nin\n")
})

test("what a command moves into a folder it makes again is its output, whatever its time", { skip }, () => {
  using at = project(["mkdir -p build/assets && cat in.txt > build/assets/a.txt", "rm -rf dist && mkdir dist && mv build/assets dist/assets"], { "in.txt": "in\n" })
  at.run()
  at.run()
  at.remove("dist")
  at.run()
  assert.equal(at.read("dist/assets/a.txt"), "in\n")
  at.write("dist/assets/a.txt", "mine\n")
  at.run()
  assert.equal(at.read("dist/assets/a.txt"), "in\n")
})

test("a file someone changes between a step's commands ends its reuse, and says why", { skip }, () => {
  // Two commands read different text, so no one checkout stands for the step. Someone else's edit: Node's own fs doesn't report it.
  using read = project(["cat in.txt > a.txt", { js: "process.getBuiltinModule('node:fs').writeFileSync('in.txt', 'two')" }, "cat in.txt > b.txt"], { "in.txt": "one" })
  assert.match(read.run().output, /step: not cached: 'in\.txt' changed while it ran/)
  read.write("in.txt", "one")
  assert.equal(read.run().reused, false)
  // An edit to what the first command wrote, seen by the second, or by none.
  using written = project(["cat in.txt > a.txt", { js: "process.getBuiltinModule('node:fs').writeFileSync('a.txt', 'mine')" }, "cat a.txt"], { "in.txt": "one" })
  assert.match(written.run().output, /step: not cached: 'a\.txt' changed while it ran/)
  using last = project(["cat in.txt > a.txt", { js: "process.getBuiltinModule('node:fs').writeFileSync('a.txt', 'mine')" }], { "in.txt": "one" })
  assert.match(last.run().output, /step: not cached: 'a\.txt' changed while it ran/)
})

test("a file a step removes stays removed: a tracked one ends its reuse, its own is not restored", { skip }, () => {
  using tracked = project(["cat in.txt && rm gone.txt"], { "in.txt": "in\n", "gone.txt": "x" })
  assert.match(tracked.run().output, /not cached: it removes 'gone\.txt'/)
  tracked.write("gone.txt", "x")
  assert.equal(tracked.run().reused, false)
  assert.equal(tracked.exists("gone.txt"), false)
  using own = project(["cat in.txt > tmp.txt", "cat tmp.txt && rm tmp.txt && cat in.txt"], { "in.txt": "in\n" })
  const first = own.run().output
  assert.equal(own.run().reused, true, first)
  assert.equal(own.exists("tmp.txt"), false)
  own.write("tmp.txt", "mine")
  assert.equal(own.run().reused, false)
})

test("a file a step reads through a link it makes and removes is an input", { skip }, () => {
  using at = project(["ln -s in.txt out.txt && cat out.txt && rm out.txt"], { "in.txt": "one" })
  at.run()
  assert.equal(at.run().reused, true)
  at.write("in.txt", "two")
  const second = at.run()
  assert.equal(second.reused, false, second.output)
  assert.match(second.output, /two/)
})

test("a file no commit has that a step reads where it moved it is an input", { skip }, () => {
  using at = project(["mv dist/a.txt b.txt && cat b.txt"], { "in.txt": "in\n", ".gitignore": "dist\nb.txt\n.effect-ci\n" })
  mkdirSync(join(at.root, "dist"))
  at.write("dist/a.txt", "one")
  at.run()
  at.write("dist/a.txt", "two")
  const second = at.run()
  assert.equal(second.reused, false, second.output)
  assert.match(second.output, /two/)
})

test("a step that hard-links a file of the project isn't reused", { skip }, () => {
  using linked = project(["ln in.txt out.txt && cat out.txt && rm out.txt"], { "in.txt": "one" })
  assert.match(linked.run().output, /not cached: 'in\.txt' changed while it ran/)
})

for (const folder of [".client", ".cache/client"]) test(`a file an install script generated into node_modules/${folder} is an input; the package manager's notes are not`, { skip }, () => {
  using at = project(["node check.mjs"], { "check.mjs": `import { fields } from './node_modules/${folder}/index.js'; import fs from 'node:fs'; fs.readdirSync('node_modules'); fs.readFileSync('node_modules/.modules.yaml'); console.log(fields)` })
  mkdirSync(join(at.root, `node_modules/${folder}`), { recursive: true })
  at.write(`node_modules/${folder}/index.js`, "export const fields = 'id email'\n")
  at.write("node_modules/.modules.yaml", "prunedAt: monday\n")
  at.run()
  // A new install of the same files, and a tool's cache.
  at.write("node_modules/.modules.yaml", "prunedAt: tuesday\n")
  mkdirSync(join(at.root, "node_modules/.vite"))
  assert.equal(at.run().reused, true)
  // The schema changed, and the install generated the client again.
  at.write(`node_modules/${folder}/index.js`, "export const fields = 'id name'\n")
  const { reused, output } = at.run()
  assert.equal(reused, false)
  assert.match(output, /id name/)
})
