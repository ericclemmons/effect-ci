// examples/supersede-by-inputs on Cloudflare, without Cloudflare: one run per commit, each check
// in its own (fake) Container, one BranchState per branch. check-a reads a/, check-b reads b/.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { gzipSync } from "node:zlib"
import { join } from "node:path"
import test from "node:test"
import * as Supersede from "@effect-ci/ci/supersede"
import { artifactsChanges, alwaysCheckMarker, BranchState, branchSupersede, checkReadsOf, reusedResult, runSuperseded, sealedVariables, supersededExitCode, untracedCheckMarker, type BranchEvent, type CheckResult, type SupersedeRun } from "./branch-supersede.ts"
import { changedRead, packReads, unpackReads } from "./packed-reads.ts"

// Push-driven, as BranchCoordinator is: the state pushes new heads and finished attempts to its
// listeners. Nothing polls, so a missed event would hang a test.
class EventedState extends BranchState {
  readonly listeners = new Set<(event: BranchEvent) => void>()
  override async push(commit: string) {
    const previous = await super.push(commit)
    if (previous !== commit && await this.head() === commit) this.emit({ head: commit })
    return previous
  }
  override async update(id: string, patch: Parameters<BranchState["update"]>[1]) {
    await super.update(id, patch)
    const attempt = patch.state && patch.state !== "running" ? await this.attempt(id) : undefined
    if (attempt) this.emit({ attempt })
  }
  emit(event: BranchEvent) { for (const listener of [...this.listeners]) listener(event) }
  // The Containers' side of BranchCoordinator's watchers: `subscribe` below listens directly.
  async watch() {}
  async unwatch() {}
}

const root = "/workspace/repository"
type Tree = Readonly<Record<string, string>>
const commits: Record<string, Tree> = {
  c0: { "a/input.txt": "one", "b/input.txt": "one", "check.mjs": "" },
  c1: { "a/input.txt": "two", "b/input.txt": "two", "check.mjs": "" },
  c2: { "a/input.txt": "three", "b/input.txt": "two", "check.mjs": "" },
  // On c1, changing only b/, twice.
  c4: { "a/input.txt": "two", "b/input.txt": "three", "check.mjs": "" },
  c5: { "a/input.txt": "two", "b/input.txt": "four", "check.mjs": "" },
  // An empty commit on c2: the same tree.
  c3: { "a/input.txt": "three", "b/input.txt": "two", "check.mjs": "" },
}
const changes = async (from: string, to: string) => Supersede.changesOf(from, to,
  [...new Set([...Object.keys(commits[from]!), ...Object.keys(commits[to]!)])]
    .filter(path => commits[from]![path] !== commits[to]![path])
    .map(path => [path in commits[from]! ? path in commits[to]! ? "M" : "D" : "A", path] as const))

const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry))
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of typeof keys === "string" ? [keys] : keys) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1)),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}

/** A check's Container: `node check.mjs <folder>` reads its folder, takes `seconds`, and can be stopped. */
const check = (options: SupersedeRun, run: string, commit: string, folder: "a" | "b", seconds: number) => {
  const command = `node check.mjs ${folder}`
  let stop: (() => void) | undefined
  let executed = 0
  let trace: string | undefined, because: object | undefined
  const result = runSuperseded(options, {
    stepId: `check-${folder}`, command, root, cwd: root, run, commit,
    execute: () => new Promise<CheckResult>((resolve, reject) => {
      executed++
      const path = `${folder}/input.txt`
      const timer = setTimeout(() => {
        trace = JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/check.mjs`, `${root}/${path}`], readDirs: [`${root}/${folder}`], writes: [] })
        resolve({ exitCode: 0, stdout: `checked ${path}: ${commits[commit]![path]}\n`, stderr: "" })
      }, seconds * 1000)
      stop = () => { clearTimeout(timer); reject(Error("Container stopped")) }
    }),
    readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : trace,
    interrupt: async () => stop?.(),
    because: why => { because = why },
  })
  return { result, executed: () => executed, because: () => because }
}

const newState = () => new EventedState(storage())

const branch = (state: EventedState, name: string, fallback?: EventedState, environment = "image"): SupersedeRun => ({
  coordinator: state, branch: name, protected: name === "main", changes, environment, ...(fallback ? { fallback } : {}),
  subscribe: async (listener: (event: BranchEvent) => void) => {
    state.listeners.add(listener)
    return async () => { state.listeners.delete(listener) }
  },
})

test("on a branch, a new commit cancels only the check whose traced inputs changed; the other one counts for it", async () => {
  const main = newState()
  const feature = newState()
  // Commit 0 on main records what each check reads.
  await main.push("c0")
  const run0 = [check(branch(main, "main"), "run0", "c0", "a", 0), check(branch(main, "main"), "run0", "c0", "b", 0)]
  for (const { result } of run0) assert.equal((await result).exitCode, 0)

  // Commit 1 changes a/ and b/: both checks run, predicted from main's traces.
  const options = branch(feature, "feature", main)
  await feature.push("c1")
  const [a1, b1] = [check(options, "run1", "c1", "a", 0.3), check(options, "run1", "c1", "b", 0.3)]
  await new Promise(resolve => setTimeout(resolve, 50))

  // Commit 2 changes only a/ while both run. Its run starts by handing the commit to the branch.
  await feature.push("c2")
  const [a2, b2] = [check(options, "run2", "c2", "a", 0.05), check(options, "run2", "c2", "b", 0.05)]

  const cancelled = await a1.result
  assert.equal(cancelled.exitCode, supersededExitCode)
  assert.match(cancelled.stderr, /superseded by c2: 'a\/input.txt' changed, cancelled; the run for c2 reruns it/)
  assert.deepEqual(await a2.result, { exitCode: 0, stdout: "checked a/input.txt: three\n", stderr: "" })
  assert.equal(a2.executed(), 1)

  // check-b ran once, on commit 1, and its result counts for commit 2.
  assert.deepEqual(await b1.result, { exitCode: 0, stdout: "checked b/input.txt: two\n", stderr: "" })
  assert.deepEqual(await b2.result, await b1.result)
  assert.equal(b2.executed(), 0)

  const timeline = (await feature.timeline()).map(line => line.slice(25))
  assert.ok(timeline.includes("c1 [check-b] node check.mjs b: c2 landed on feature, inputs unchanged: keeps running for c2"), timeline.join("\n"))
  assert.ok(timeline.includes("c2 [check-b] node check.mjs b: running on c1, inputs unchanged: waiting for the result of run run1. If someone stopped that run, start this step again: both go on"), timeline.join("\n"))
  assert.ok(timeline.includes("c2 [check-b] node check.mjs b: passed on c1, counts for c2: inputs unchanged"), timeline.join("\n"))

  // A finished, passed check whose inputs are unchanged is reused, not rerun.
  const again = check(options, "run3", "c2", "b", 0.05)
  assert.deepEqual(await again.result, await b1.result)
  assert.equal(again.executed(), 0)
})

test("a check cancelled before any run of it is on record says that, and the next run that it was superseded, not that it failed", async () => {
  const state = newState(), options = branch(state, "feature")
  await state.push("c1")
  const first = check(options, "run1", "c1", "a", 0.3)
  await new Promise(resolve => setTimeout(resolve, 50))
  await state.push("c2")
  assert.match((await first.result).stderr, /superseded by c2: nothing earlier to compare with on this version, cancelled; the run for c2 reruns it/)
  const next = check(options, "run2", "c2", "a", 0)
  assert.equal((await next.result).exitCode, 0)
  assert.deepEqual([next.executed(), next.because()], [1, { reason: "superseded", name: "c1" }])
})

test("a check's pass counts only in the image it ran in", async () => {
  const state = newState()
  await state.push("c0")
  const node24 = branch(state, "main", undefined, "node:24"), node26 = branch(state, "main", undefined, "node:26")
  const first = check(node24, "run0", "c0", "a", 0)
  assert.equal((await first.result).exitCode, 0)
  for (const [options, run, executed] of [[node26, "run1", 1], [node26, "run2", 0], [node24, "run3", 1], [node24, "run4", 0]] as const) {
    const next = check(options, run, "c0", "a", 0)
    assert.equal((await next.result).exitCode, 0)
    assert.equal(next.executed(), executed, `${run} in ${options.environment}`)
  }
})

for (const [name, aStart, aTakes, bStart, bTakes] of [["the older one ends last", 0, 0.2, 0.05, 0.02], ["in order", 0, 0.02, 0.08, 0.02], ["the older one starts last", 0.1, 0.02, 0, 0.02]] as const)
  for (const secrets of [[], ["TOKEN"]]) test(`two landed commits run a step at once, ${name}, ${secrets.length ? "with a secret: the newer one stays live" : "with none: the next run reruns it"}`, async () => {
    const main = newState()
    const options: SupersedeRun = { ...branch(main, "main"), landed: async () => ["c3", "c2", "c1"], }
    let live = "", going = 0, most = 0
    const deploy = async (run: string, commit: string, delay: number, takes: number, forced = false) => {
      await new Promise(resolve => setTimeout(resolve, delay * 1000))
      return (await runSuperseded({ ...options, forced }, { stepId: "deploy", command: "deploy", root, cwd: root, run, commit, ...(secrets.length ? { variables: { TOKEN: { secret: true, seen: "x" } } } : {}), interrupt: async () => {},
        execute: async () => {
          most = Math.max(most, ++going)
          await new Promise(resolve => setTimeout(resolve, takes * 1000))
          going--
          live = commits[commit]!["a/input.txt"]!
          return { exitCode: 0, stdout: "", stderr: "" }
        },
        readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/a/input.txt`], readDirs: [], writes: [] }) })).exitCode
    }
    await main.push("c1"); await main.push("c2")
    const [older, newer] = await Promise.all([deploy("A", "c1", aStart, aTakes), deploy("B", "c2", bStart, bTakes)])
    assert.equal(newer, 0)
    if (secrets.length) {
      assert.equal(live, "three", "at once, with no later run")
      assert.equal(most, 1, "never alongside")
      assert.equal(older, name === "the older one starts last" ? supersededExitCode : 0)
    }
    await main.push("c3") // c2's files
    await deploy("C", "c3", 0, 0)
    assert.equal(live, "three")
    if (!secrets.length) return
    await main.push("c1")
    assert.equal(await deploy("A by hand", "c1", 0, 0, true), 0)
    assert.equal(live, "two", "a run by hand ships an older commit")
  })

for (const deploys of [true, false]) test(`a run stopped from outside never holds up a later one: ${deploys ? "a deploy waiting its turn" : "a check waiting for its result"}`, async () => {
  const main = newState(), asked: string[] = []
  const start = (run: string, commit: string, alive: boolean, execute: () => Promise<CheckResult>, forced = false) => runSuperseded({ ...branch(main, "main"), forced,
    ...(deploys ? { landed: async () => ["c2"] } : {}), alive: async name => { if (name === "stopped") asked.push(name); return name !== "stopped" || alive } }, {
    stepId: "deploy", command: "deploy", root, cwd: root, run, commit, interrupt: async () => {}, execute,
    ...(deploys ? { variables: { TOKEN: { secret: true, seen: "x" } } } : {}),
    readFile: async path => path.endsWith(".reads") ? undefined : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/a/input.txt`], readDirs: [], writes: [] }) })
  const passes = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  await main.push("c2")
  await start("first", "c2", true, passes)
  void start("stopped", "c2", true, () => new Promise(() => {}), true)
  await new Promise(resolve => setTimeout(resolve, 20))
  asked.length = 0
  assert.equal((await start("next", "c2", false, passes)).exitCode, 0)
  assert.deepEqual(asked, ["stopped"], "asked once, not polled")
  assert.ok((await main.timeline()).some(line => line.includes("run stopped was stopped, and so is its Container")))
})

for (const deploys of [true, false]) test(`its run is stopped while a later one waits: starting the step again lets both go on: ${deploys ? "a deploy" : "a check"}`, async () => {
  const main = newState()
  let alive = true
  const start = (run: string, commit: string, execute: () => Promise<CheckResult>, forced = false) => runSuperseded({ ...branch(main, "main"), forced,
    ...(deploys ? { landed: async () => ["c2"] } : {}), alive: async name => name !== "stopped" || alive }, {
    stepId: "deploy", command: "deploy", root, cwd: root, run, commit, interrupt: async () => {}, execute,
    ...(deploys ? { variables: { TOKEN: { secret: true, seen: "x" } } } : {}),
    readFile: async path => path.endsWith(".reads") ? undefined : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/a/input.txt`], readDirs: [], writes: [] }) })
  const passes = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  await main.push("c2")
  void start("stopped", "c2", () => new Promise(() => {}))
  await new Promise(resolve => setTimeout(resolve, 20))
  const waiting = start("waiting:node", "c2", passes)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.match((await main.timeline()).join("\n"), /waiting for .*run stopped\. If someone stopped that run, start this step again: both go on/)
  assert.deepEqual(await main.waiting("waiting"), ["deploy: waiting for the result of run stopped. If someone stopped that run, start this step again: both go on"])
  assert.deepEqual(await main.waiting("wait"), [], "another run")
  alive = false
  assert.equal((await start("again", "c2", passes, true)).exitCode, 0)
  assert.equal((await waiting).exitCode, 0)
  assert.deepEqual(await main.waiting("waiting"), [])
})

test("a pass in the fallback image, not the one the host chose, counts for no other run", async () => {
  const state = newState()
  await state.push("c0")
  let executed = 0
  const run = (name: string) => runSuperseded(branch(state, "main"), {
    stepId: "test", command: "node --test", root, cwd: root, run: name, commit: "c0",
    execute: async () => { executed++; return { exitCode: 0, stdout: "", stderr: "" } },
    // What the command leaves where `CIInternal.otherImageFile` exists.
    readFile: async path => path.endsWith(".reads") ? undefined : JSON.stringify({ incomplete: "ran in another image" }), interrupt: async () => {},
  })
  assert.equal((await run("run0")).exitCode, 0)
  assert.equal((await run("run1")).exitCode, 0)
  assert.equal(executed, 2)
})

test("where the tracer can't start, the check runs once without it, and its pass counts for no other run", async () => {
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-tracer-"))
  try {
    const state = newState()
    await state.push("c0")
    const tracer = join(folder, "tracer")
    const run = (name: string) => runSuperseded({ ...branch(state, "main"), tracer }, {
      stepId: "test", command: "echo ran >> ran.txt; echo output", root: folder, cwd: folder, run: name, commit: "c0",
      execute: async text => {
        const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", text], { cwd: folder, encoding: "utf8" })
        return { exitCode: status ?? 1, stdout, stderr }
      },
      readFile: async path => existsSync(join(folder, path)) ? readFileSync(join(folder, path), "utf8") : undefined, interrupt: async () => {},
    })
    // What an older glibc answers, then what a system without the tracer's loader does.
    for (const script of ["#!/bin/sh\necho \"version 'GLIBC_2.34' not found\" >&2; exit 1\n", "#!/no/such/loader\n"]) {
      writeFileSync(tracer, script)
      chmodSync(tracer, 0o755)
      writeFileSync(join(folder, "ran.txt"), "")
      assert.deepEqual(await run("run1"), { exitCode: 0, stdout: "output\n", stderr: "" })
      assert.equal((await run("run2")).exitCode, 0)
      assert.equal(readFileSync(join(folder, "ran.txt"), "utf8"), "ran\nran\n", "once in each run")
    }
    assert.ok((await state.timeline()).some(line => line.endsWith("passed untraced: the tracer can't start in this image")))
    // One that starts traces the check, once.
    writeFileSync(tracer, `#!/bin/sh\nout=$1; shift; "$@"; s=$?; echo '{"exitCode":0,"incomplete":null,"reads":[],"readDirs":[],"writes":[]}' > "$out"; exit $s\n`)
    writeFileSync(join(folder, "ran.txt"), "")
    assert.deepEqual(await run("run3"), { exitCode: 0, stdout: "output\n", stderr: "" })
    assert.equal(readFileSync(join(folder, "ran.txt"), "utf8"), "ran\n")
  } finally {
    rmSync(folder, { force: true, recursive: true })
  }
})

test("a push cancels only its own branch's older work: not another branch's, and not another check of the same push", async () => {
  const main = newState(), mine = newState(), theirs = newState()
  await main.push("c0")
  for (const folder of ["a", "b"] as const) await check(branch(main, "main"), "run0", "c0", folder, 0).result
  await mine.push("c1")
  // Two checks of one push, running at the same time.
  const checks = (["a", "b"] as const).map(folder => check(branch(mine, "mine", main), "run1", "c1", folder, 0.2))
  await new Promise(resolve => setTimeout(resolve, 50))
  // The commit that cancels check-a on its own branch (the test above) goes to another one.
  await theirs.push("c2")
  await check(branch(theirs, "theirs", main), "run2", "c2", "a", 0).result
  for (const { result, executed } of checks) assert.deepEqual([(await result).exitCode, executed()], [0, 1])
  assert.ok(!(await mine.timeline()).some(line => line.includes("superseded")))
})

test("on the protected default branch, a new commit never cancels a running check", async () => {
  const main = newState()
  const options = branch(main, "main")
  await main.push("c0")
  for (const { result } of [check(options, "run0", "c0", "a", 0), check(options, "run0", "c0", "b", 0)]) await result
  await main.push("c1")
  const a1 = check(options, "run1", "c1", "a", 0.2)
  await new Promise(resolve => setTimeout(resolve, 50))
  await main.push("c2")
  assert.deepEqual(await a1.result, { exitCode: 0, stdout: "checked a/input.txt: two\n", stderr: "" })
  const timeline = (await main.timeline()).map(line => line.slice(25))
  assert.ok(timeline.includes("c1 [check-a] node check.mjs a: c2 landed on main, the protected branch: never cancelled, keeps running for c1"), timeline.join("\n"))
  assert.ok(!timeline.some(line => line.includes("superseded")))
})

test("Artifacts changes match git diff --name-status: added, deleted and modified paths, and the folders they change", async () => {
  // A content-addressed fake of the Artifacts binding: trees by hash.
  const objects = new Map<string, unknown>()
  const put = (value: unknown) => { const hash = JSON.stringify(value).length.toString(16).padStart(40, "0") + objects.size; objects.set(hash, value); return hash }
  const tree = (files: Tree): string => {
    const children = new Map<string, Tree>()
    const entries: Array<{ name: string; mode: string; hash: string; type: string }> = []
    for (const [path, text] of Object.entries(files)) {
      const [head, ...rest] = path.split("/")
      if (rest.length) children.set(head!, { ...children.get(head!), [rest.join("/")]: text })
      else entries.push({ name: head!, mode: "100644", hash: `blob:${text}`, type: "blob" })
    }
    for (const [name, child] of children) entries.push({ name, mode: "40000", hash: tree(child), type: "tree" })
    return put(entries)
  }
  const commit = (files: Tree) => put({ treeHash: tree(files) })
  const from = commit({ "a/input.txt": "one", "b/input.txt": "one", "c/old.txt": "x" })
  const to = commit({ "a/input.txt": "two", "b/input.txt": "one", "d/e/new.txt": "y" })
  const artifacts = {
    get: async () => ({
      readCommit: async (hash: string) => objects.get(hash),
      readTree: async (hash: string) => objects.get(hash),
      [Symbol.dispose]: () => {},
    }),
  } as unknown as Artifacts
  const changes = await artifactsChanges(artifacts, "repo")(from, to)
  assert.deepEqual([...changes.files].sort(), ["a/input.txt", "c", "c/old.txt", "d", "d/e", "d/e/new.txt"])
  assert.deepEqual([...changes.dirs].sort(), ["", "c", "d", "d/e"])
  // Files in a folder that was there and stays change its own listing, never its parents'.
  const nested = await artifactsChanges(artifacts, "repo")(from, commit({ "a/input.txt": "one", "a/b/c/new.txt": "x", "b/input.txt": "one", "c/old.txt": "x" }))
  assert.deepEqual([[...nested.files].sort(), [...nested.dirs].sort()], [["a/b", "a/b/c", "a/b/c/new.txt"], ["a", "a/b", "a/b/c"]])
  // A tree or commit Artifacts doesn't have: anything may have changed, so nothing is reused. Read again the next time.
  const same = commit({ "a/input.txt": "one", "b/input.txt": "two" }), root = (objects.get(same) as { treeHash: string }).treeHash
  for (const lost of [same, root, (objects.get(root) as Array<{ hash: string }>)[1]!.hash]) {
    const kept = objects.get(lost), changes = artifactsChanges(artifacts, `lost-${lost}`)
    objects.delete(lost)
    const unread = await changes(from, same)
    assert.equal(changedRead(packReads({ files: { "README.md": true }, dirs: {} }), unread), "an unreadable diff")
    objects.set(lost, kept)
    assert.ok((await changes(from, same)).files.has("b/input.txt"))
  }
})

test("a check that read Git's list and a file names the file that changed, and the list only when no file it read did", () => {
  const record = { files: { ".git/index": true, ".git/refs/heads/main": true, "src/a.ts": true }, dirs: {}, answers: { "its files": "" } }
  const after = (path: string) => Supersede.changedInput(record, Supersede.changesOf("c0", "c1", [["M", path]]))
  assert.equal(after("src/a.ts"), "src/a.ts")
  assert.equal(after("README.md"), ".git, asked for its files")
  assert.equal(Supersede.changedInput({ ...record, answers: {} }, Supersede.changesOf("c0", "c1", [["M", "README.md"]])), ".git/index")
})

test("what a check wrote, and what it used under node_modules, is changed by a commit that changes a file there", () => {
  const of = (trace: object) => checkReadsOf(root, root, { exitCode: 0, incomplete: null, followed: true, reads: [`${root}/package.json`], readDirs: [], writes: [], ...trace } as Parameters<typeof checkReadsOf>[2])
  const after = (trace: object, path: string, status = "M") => Supersede.changedInput(of(trace)!, Supersede.changesOf("c0", "c1", [[status, path]]))
  // Git may track a fixture there; an install is in no commit.
  const fixture = "test/fixtures/node_modules/dep/index.js"
  assert.equal(after({ reads: [`${root}/${fixture}`] }, fixture), "test/fixtures/node_modules/**")
  assert.equal(after({ writes: [`${root}/${fixture}`] }, fixture), "test/fixtures/node_modules/**")
  // A build that writes too many files to list keeps its reads, and still sees a commit to one of them.
  const built = Array.from({ length: 20_000 }, (_, i) => `${root}/packages/app/dist/assets/generated/module-${i % 90}/chunk-${i}.js`)
  assert.equal(after({ writes: built }, "README.md"), undefined)
  assert.equal(after({ writes: built }, "package.json"), "package.json")
  assert.equal(after({ writes: built }, "packages/app/dist/assets/generated/module-1/chunk-1.js"), "packages/app/dist/assets/generated/module-1/**")
  // A folder of its own for each file: their parents stand in.
  const spread = Array.from({ length: 20_000 }, (_, i) => `${root}/${i % 2 ? "out" : "dist"}/${"generated-".repeat(4)}${i}/index.js`)
  assert.equal(after({ writes: spread }, "README.md"), undefined)
  assert.equal(after({ writes: spread }, "out/new.js", "A"), "out/**")
  // A listed folder counts even when the check writes into it.
  assert.equal(after({ readDirs: [`${root}/src`], writes: [`${root}/src/gen.txt`] }, "src/new.test.ts", "A"), "src/")
})

test("a check that read tens of thousands of files is reused, and each one still reruns it", async () => {
  const main = newState(), read = Array.from({ length: 60_000 }, (_, i) => `packages/app-${i % 40}/src/features/module-${i}/component-${i}.tsx`)
  const looked = "packages/app-3/src/missing.config.ts"
  const run = async (name: string, commit: string, changed: ReadonlyArray<readonly [string, string]>, reads = read) => {
    let executed = 0
    const trace = JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [...reads, looked].map(path => `${root}/${path}`), readDirs: [`${root}/packages`], writes: [] })
    await main.push(commit)
    const { exitCode, stderr } = await runSuperseded({ ...branch(main, "main"), changes: async (from, to) => Supersede.changesOf(from, to, from === to ? [] : changed) }, {
      stepId: "big", command: "vp test", root, cwd: root, run: name, commit, interrupt: async () => {},
      execute: async () => (executed++, { exitCode: 0, stdout: "", stderr: "" }), readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : trace })
    assert.equal(exitCode, 0)
    assert.equal(stderr, reads === read ? "" : "effect-ci: it read 200001 files, most in packages/app-3/src, more than a record holds: it runs again on every push\n")
    return executed
  }
  assert.equal(await run("run0", "c0", []), 1)
  assert.equal(await run("run1", "c1", [["M", "README.md"]]), 0, (await main.timeline()).join("\n"))
  assert.equal(await run("run2", "c2", [["M", read[59_999]!]]), 1)
  assert.equal(await run("run3", "c3", [["A", looked]]), 1, "a file it looked for and didn't find now exists")
  assert.equal(await run("run4", "c4", [["A", "packages/new.ts"]]), 1, "a folder it listed has another file")
  // Too many: it runs each time, and the log says why.
  const many = Array.from({ length: 200_000 }, (_, i) => `packages/app-${i % 40}/src/features/module-${i}/component-${i}.tsx`)
  assert.equal(await run("run5", "c5", [["M", read[0]!]], many), 1)
  assert.equal(await run("run6", "c0", [["M", "README.md"]], many), 1)
  assert.match((await main.timeline()).join("\n"), /passed untraced: it read 200001 files, most in packages\/app-\d+\/src, more than a record holds/)
})

test("a stored record that can't be read whole says nothing of what a check read", () => {
  const reads = { files: { "a.ts": true, "b/é\ud800.ts": true, __proto__x: true }, dirs: { "": true, "b/**": true } } as const
  const packed = packReads(reads)!
  assert.deepEqual(unpackReads(structuredClone(packed)), reads)
  for (const broken of [undefined, reads, new Uint8Array(), packed.slice(0, -9), packed.map((byte, i) => i === 20 ? byte ^ 255 : byte), new Uint8Array(gzipSync('[["a.ts"]]')), new Uint8Array(gzipSync('[["a.ts",1],[]]'))])
    assert.equal(unpackReads(broken), undefined)
  assert.equal(changedRead(packed.slice(0, -9), Supersede.changesOf("c0", "c0", [])), "a record that can't be read")
})

// COST-GUARD: each check builds its own diff, so trees (content-addressed) are read once per isolate, not once per check.
test("a second check's diff of the same commits reads no tree again", async () => {
  const objects = new Map<string, unknown>([
    ["c1", { treeHash: "t1" }], ["c2", { treeHash: "t2" }],
    ["t1", [{ name: "a", mode: "40000", hash: "ta1", type: "tree" }]], ["t2", [{ name: "a", mode: "40000", hash: "ta2", type: "tree" }]],
    ["ta1", [{ name: "x", mode: "100644", hash: "b1", type: "blob" }]], ["ta2", [{ name: "x", mode: "100644", hash: "b2", type: "blob" }]],
  ])
  let reads = 0
  const artifacts = {
    get: async () => ({
      readCommit: async (hash: string) => (reads++, objects.get(hash)),
      readTree: async (hash: string) => (reads++, objects.get(hash)),
      [Symbol.dispose]: () => {},
    }),
  } as unknown as Artifacts
  const repo = `shared-${crypto.randomUUID()}`
  assert.deepEqual([...(await artifactsChanges(artifacts, repo)("c1", "c2")).files], ["a/x"])
  const first = reads
  assert.deepEqual([...(await artifactsChanges(artifacts, repo)("c1", "c2")).files], ["a/x"])
  assert.equal(reads, first)
})

/** A feature branch whose checks main traced on c0: check-b reads only b/. */
const traced = async () => {
  const main = newState()
  await main.push("c0")
  await check(branch(main, "main"), "run0", "c0", "b", 0).result
  const feature = newState()
  await feature.push("c1")
  return { feature, options: branch(feature, "feature", main) }
}

test("a run dies with a check in flight: once it ended, the newer run waiting for it stops waiting and runs the check itself", async () => {
  const reason = "run dead ended without its result"
  const { feature, options } = await traced()
  // The dying run starts check-b on c1, then dies: its Container and Workflow are gone.
  // Nothing it does reaches the coordinator after that.
  let alive = true
  let kill = () => {}
  const coordinator = new Proxy(feature, { get: (target, property) => {
    const value = Reflect.get(target, property) as unknown
    return typeof value === "function" ? (...args: Array<unknown>) => alive ? value.apply(target, args) : Promise.resolve() : value
  } })
  const dying = runSuperseded({ ...options, coordinator }, {
    stepId: "check-b", command: "node check.mjs b", root, cwd: root, run: "dead", commit: "c1",
    execute: () => new Promise<CheckResult>((_, reject) => { kill = () => reject(Error("Container gone")) }),
    readFile: async () => undefined, interrupt: async () => {},
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  alive = false
  kill()
  await dying.catch(() => undefined)
  const attempt = (await feature.latest(JSON.stringify(["reads-14", "image", "check-b", "node check.mjs b", root]), "run2"))!
  assert.deepEqual([attempt.run, attempt.state], ["dead", "running"], "the coordinator still thinks it runs")

  // c2 leaves b/ alone, so its run waits for c1's check-b, until the dead run ended.
  await feature.push("c2")
  const waiting = check(options, "run2", "c2", "b", 0.01)
  // The dead run's Workflow ends (supersede:end) while the newer run waits.
  setTimeout(() => void feature.ended("dead"), 30)
  assert.deepEqual(await waiting.result, { exitCode: 0, stdout: "checked b/input.txt: two\n", stderr: "" })
  assert.equal(waiting.executed(), 1, "it ran the check itself")
  const timeline = (await feature.timeline()).map(line => line.slice(25))
  assert.ok(timeline.includes("c2 [check-b] node check.mjs b: running on c1, inputs unchanged: waiting for the result of run dead. If someone stopped that run, start this step again: both go on"), timeline.join("\n"))
  assert.ok(timeline.some(line => line.startsWith(`c2 [check-b] node check.mjs b: on c1 stopped waiting: ${reason}`) && line.endsWith(": running on c2")), timeline.join("\n"))
  // Marked, so no later run waits for it either.
  assert.equal((await feature.attempt(attempt.id))?.abandoned?.startsWith(reason), true)
})

test("a check in flight is waited for, however long it takes", async () => {
  const { feature, options } = await traced()
  const b1 = check(options, "run1", "c1", "b", 0.3)
  await new Promise(resolve => setTimeout(resolve, 30))
  await feature.push("c2")
  const b2 = check(options, "run2", "c2", "b", 0.01)
  assert.deepEqual(await b2.result, await b1.result)
  assert.equal(b2.executed(), 0, "it took the result of c1's check")
})

test("a check that can't run under a tracer (trace: false) runs as is, and passes untraced", async () => {
  const feature = newState()
  await feature.push("c0")
  const executed: Array<string> = []
  const run = (command: string) => runSuperseded(branch(feature, "feature"), {
    stepId: "test", command, root, cwd: root, run: "run1", commit: "c0",
    execute: async text => { executed.push(text); return { exitCode: 0, stdout: "", stderr: "" } },
    readFile: async () => undefined, interrupt: async () => {},
  })
  await run(`${untracedCheckMarker} node --test`)
  await run("node check.mjs a")
  assert.ok(executed[0]!.endsWith(`; /bin/sh -c '${untracedCheckMarker} node --test'`), "no tracer around it")
  assert.doesNotMatch(executed[0]!, /effect-ci-trace/)
  assert.match(executed[1]!, /effect-ci-trace/, "every other check is traced")
  const timeline = (await feature.timeline()).map(line => line.slice(25))
  assert.ok(timeline.some(line => line.endsWith("passed untraced: no trace")), timeline.join("\n"))
})

test("an untraced check that passed counts for its own commit only, not for one with the same files", async () => {
  const feature = newState()
  const executed: Array<string> = []
  const run = async (name: string, commit: string) => {
    await feature.push(commit)
    return runSuperseded(branch(feature, "feature"), {
      stepId: "test", command: `${untracedCheckMarker} node --test`, root, cwd: root, run: name, commit,
      execute: async () => { executed.push(commit); return { exitCode: 0, stdout: `tested ${commit}\n`, stderr: "" } },
      readFile: async () => undefined, interrupt: async () => {},
    })
  }
  await run("run1", "c2")
  assert.equal((await run("run2", "c2")).stdout, "tested c2\n", "the same commit")
  assert.deepEqual(executed, ["c2"])
  await run("run3", "c3")
  assert.deepEqual(executed, ["c2", "c3"], "c3 has c2's files, but the check may have read the commit's message")
})

test("main's own run of a commit the merge queue landed reuses the queue run's pass of that exact commit, not of another", async () => {
  const queue = newState(), main = newState()
  const executed: Array<string> = []
  const run = (options: SupersedeRun, name: string, commit: string) => runSuperseded(options, {
    stepId: "check-a", command: "node check.mjs a", root, cwd: root, run: name, commit,
    execute: async () => { executed.push(`${name}@${commit}`); return { exitCode: 0, stdout: `checked ${commit}\n`, stderr: "" } },
    readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/check.mjs`, `${root}/a/input.txt`], readDirs: [], writes: [] }),
    interrupt: async () => {},
  })
  await queue.push("c2")
  await run({ ...branch(queue, "queue/main/c2"), protected: true }, "queue-run", "c2")
  await main.push("c2")
  const landed = { ...branch(main, "main"), landedFrom: queue }
  assert.equal((await run(landed, "main-run", "c2")).stdout, "checked c2\n", "the queue run's pass is what landed c2")
  assert.deepEqual(executed, ["queue-run@c2"])
  assert.ok((await main.timeline()).some(line => line.includes("merge queue")), "main's timeline says where the pass came from")
  // Another commit (even with c2's tree) is not what the queue run proved.
  await main.push("c3")
  await run({ ...branch(newState(), "main"), landedFrom: queue }, "main-run-2", "c3")
  assert.deepEqual(executed, ["queue-run@c2", "main-run-2@c3"])
})

test("only main's run of the exact commit its queue landed may borrow the queue run's pass: never a branch, another commit, or a failed candidate", async () => {
  // Which coordinators a run gets (branchSupersede): a name per Durable Object.
  const namespace = { getByName: (name: string) => name } as unknown as DurableObjectNamespace
  const options = (ref: string, queue = false, revision = "c".repeat(40)) =>
    branchSupersede({ namespace, repository: "repo", ref, revision, ...(queue ? { queue: { base: "main" } } : {}), defaultBranch: "main", environment: "image", changes })!
  const sha = "c".repeat(40)
  const candidate = JSON.stringify(["queue", "repo", "main", sha])
  assert.equal(options("refs/heads/main").landedFrom as unknown, candidate, "main's run of c borrows from c's candidate only")
  assert.equal(options("refs/heads/feature").landedFrom, undefined, "a branch run of the same commit borrows nothing")
  assert.equal(options(`refs/effect-ci/queue/main/${sha}`, true).landedFrom, undefined, "a candidate borrows nothing")
  assert.equal(options(`refs/effect-ci/queue/main/${sha}`, true).coordinator as unknown, candidate)
  // Only the host queues a commit. No branch's name, and no ref a run was started with, reaches a candidate's records.
  for (const name of [`queue/main/${sha}`, `main/${sha}`, `effect-ci/queue/main/${sha}`, candidate, `","${sha}`])
    assert.equal(options(`refs/heads/${name}`).coordinator as unknown, JSON.stringify(["branch", "repo", name]))
  assert.equal(branchSupersede({ namespace, repository: "repo", ref: `refs/effect-ci/queue/main/${sha}`, revision: sha, defaultBranch: "main", environment: "image", changes }), undefined)
  assert.equal(options(`refs/effect-ci/queue/main/${sha}`, true).protected, true, "nothing supersedes a candidate")

  // A candidate's attempt that did not pass is not borrowed.
  const queue = newState(), main = newState()
  const executed: Array<string> = []
  const run = (o: SupersedeRun, name: string, exitCode: number) => runSuperseded(o, {
    stepId: "check-a", command: "node check.mjs a", root, cwd: root, run: name, commit: "c2",
    execute: async () => { executed.push(name); return { exitCode, stdout: "", stderr: "" } },
    readFile: async () => undefined, interrupt: async () => {},
  })
  await queue.push("c2")
  await run({ ...branch(queue, "queue/main/c2"), protected: true }, "queue-run", 1)
  await main.push("c2")
  await run({ ...branch(main, "main"), landedFrom: queue }, "main-run", 0)
  assert.deepEqual(executed, ["queue-run", "main-run"], "a failed candidate's attempt counts for nothing")
})

test("before it starts a check's Container, main's run of a commit its queue landed finds the queue run's pass: landing starts no Container", async () => {
  const queue = newState(), main = newState()
  const check = { stepId: "check-a", command: "node check.mjs a", cwd: root }
  await queue.push("c2")
  await runSuperseded({ ...branch(queue, "queue/main/c2"), protected: true }, {
    ...check, root, run: "queue-run", commit: "c2",
    execute: async () => ({ exitCode: 0, stdout: "checked c2\n", stderr: "" }),
    readFile: async () => undefined, interrupt: async () => {},
  })
  await main.push("c2")
  const landed = { ...branch(main, "main"), landedFrom: queue }
  assert.equal((await reusedResult(landed, { ...check, run: "main-run", commit: "c2" }))?.stdout, "checked c2\n", "the queue run's pass, before any Container")
  assert.ok((await main.timeline()).some(line => line.includes("merge queue")), "main's timeline says where the pass came from")
  assert.equal((await main.latest(JSON.stringify(["reads-14", "image", check.stepId, check.command, check.cwd]), "next-run"))?.state, "passed", "main now holds the pass itself")
  await main.push("c3")
  assert.equal(await reusedResult({ ...branch(newState(), "main"), landedFrom: queue }, { ...check, run: "main-run-2", commit: "c3" }), undefined,
    "another commit, even with c2's tree, isn't what the queue proved")
})

// c4 may have deployed under another name (a step that wraps this one), so nothing of it is on record here.
test("a pass doesn't count again after a commit that changed what it read, though a revert restored it", async () => {
  const main = newState()
  const run = async (name: string, commit: string) => {
    let ran = false
    const check = { stepId: "deploy", command: "deploy", cwd: root, run: name, commit }
    if (await reusedResult(branch(main, "main"), check)) return "reused"
    await runSuperseded(branch(main, "main"), { ...check, root, interrupt: async () => {},
      execute: async () => { ran = true; return { exitCode: 0, stdout: "", stderr: "" } },
      readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/b/input.txt`], readDirs: [], writes: [] }) })
    return ran ? "ran" : "reused"
  }
  await main.push("c1")
  assert.equal(await run("one", "c1"), "ran")
  await main.push("c2")
  assert.equal(await run("two", "c2"), "reused", "c2 left b/ alone")
  await main.push("c4") // changes b/; its run never asks for this step
  await main.push("c3") // c2's files again
  assert.equal(await run("three", "c3"), "ran")
  // An older commit's run again: it is the last thing that shipped.
  await main.push("c4")
  await main.push("c2")
  assert.equal(await run("four", "c2"), "ran")
  for (let pushed = 0; pushed < 60; pushed++) await main.push(pushed % 2 ? "c2" : "c3")
  assert.equal(await run("five", "c2"), "ran", "more commits since than it keeps: it can't tell")
})

// RETENTION: snapshots go after ~1 day idle (the snapshot ledger's alarm). Reuse never reads
// one: a branch's pass lives in its BranchCoordinator (and receipts in the Host Object), both
// Durable Object storage with no expiry. Only the first push after the sweep starts colder.
test("a branch idle past the snapshot sweep still reuses its pass, before any Container", async () => {
  const feature = newState()
  const executed: Array<string> = []
  const check = { stepId: "test", command: `${untracedCheckMarker} node --test`, cwd: root }
  await feature.push("c2")
  await runSuperseded(branch(feature, "feature"), {
    ...check, root, run: "run1", commit: "c2",
    execute: async () => { executed.push("c2"); return { exitCode: 0, stdout: "tested c2\n", stderr: "" } },
    readFile: async () => undefined, interrupt: async () => {},
  })
  const now = Date.now
  Date.now = () => now() + 25 * 60 * 60 * 1000 // a day later: every snapshot of the branch swept
  try {
    assert.equal((await reusedResult(branch(feature, "feature"), { ...check, run: "run2", commit: "c2" }))?.stdout, "tested c2\n",
      "the pass, found before any Container or snapshot")
  } finally { Date.now = now }
  assert.deepEqual(executed, ["c2"])
})

/** One host's merge queue: a coordinator per candidate, and the commits that landed, newest first. */
const mergeQueue = () => {
  const objects = new Map<string, EventedState>(), landed: Array<string> = [], executed: Array<string> = [], asked: Array<string> = []
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, newState()).get(name)! } as unknown as DurableObjectNamespace
  const options = (commit: string, queue: boolean, environment: string, forced: boolean): SupersedeRun => {
    const found = branchSupersede({ namespace, repository: "repo", ref: queue ? undefined : "refs/heads/main", revision: commit,
      ...(queue ? { queue: { base: "main" } } : {}), landings: async () => { asked.push("landings"); return landed },
      pushed: async () => { asked.push("pushed"); return { branch: "feature", runs: [] } }, defaultBranch: "main", environment, changes, ...(forced ? { forced } : {}) })!
    return { ...branch(found.coordinator as EventedState, found.branch), ...found }
  }
  /** Runs check-a (it reads a/) as the host does: asks for a pass first, then in its Container. */
  const run = async (commit: string, { queue = true, environment = "image", exitCode = 0, command = "node check.mjs a", container = false, forced = false, by = "" } = {}) => {
    const name = `${queue ? "queue" : "main"}-run@${commit}${by}`
    const check = { stepId: "check-a", command, cwd: root, run: name, commit }
    if (!container && await reusedResult(options(commit, queue, environment, forced), check)) return "reused"
    const before = executed.length
    if (!queue) await options(commit, queue, environment, forced).coordinator.push(commit)
    await runSuperseded(options(commit, queue, environment, forced), { ...check, root,
      execute: async () => { executed.push(name); return { exitCode, stdout: "", stderr: "" } },
      readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/check.mjs`, `${root}/a/input.txt`], readDirs: [], writes: [] }),
      interrupt: async () => {} })
    return executed.length > before ? "ran" : "reused"
  }
  return { run, asked, land: (commit: string) => { landed.unshift(commit) } }
}

test("a check that must run looks up its branch's runs and what landed once, for the pass and for the reason both", async () => {
  const { run, land, asked } = mergeQueue()
  await run("c0")
  land("c0")
  asked.length = 0
  assert.equal(await run("c1", { container: true }), "ran", "c1 changed a/")
  assert.deepEqual(asked.sort(), ["landings", "pushed"])
})

test("a merge queue run reuses the pass that landed an earlier commit when the check's inputs are unchanged", async () => {
  for (const container of [false, true]) {
    const { run, land } = mergeQueue()
    assert.equal(await run("c0", { container }), "ran")
    land("c0")
    assert.equal(await run("c1", { container }), "ran", "c1 changed a/")
    land("c1")
    assert.equal(await run("c1", { queue: false, container }), "reused", "main's run takes the pass that landed it")
    assert.equal(await run("c4", { container }), "reused", "c4 changed only b/")
    // c4's own record holds it, so main's run of c4 and the next candidate find it there.
    land("c4")
    assert.equal(await run("c4", { queue: false, container }), "reused")
    assert.equal(await run("c5", { container }), "reused", "c5 changed only b/ again")
  }
})

test("a merge queue run never reuses a pass from before something else landed for the same check", async () => {
  const back = mergeQueue()
  await back.run("c2")
  back.land("c2")
  back.land("c1") // its run never asked for this check
  assert.equal(await back.run("c3"), "ran", "c1 changed a/ in between, and c3 is c2's tree again")

  const image = mergeQueue()
  await image.run("c1")
  image.land("c1")
  await image.run("c4", { environment: "another image" })
  image.land("c4")
  assert.equal(await image.run("c5"), "ran", "the check last ran in another image")
})

test("main runs a check whose pass the merge queue reused, when main ran something else since", async () => {
  const { run, land } = mergeQueue()
  for (const commit of ["c0", "c1"]) { await run(commit); land(commit); assert.equal(await run(commit, { queue: false }), "reused") }
  assert.equal(await run("c0", { queue: false, forced: true, by: " by hand" }), "ran", "someone ships c0 again")
  assert.equal(await run("c4"), "reused", "in the queue: c1's pass")
  land("c4")
  assert.equal(await run("c4", { queue: false }), "ran", "c0 is what main ran last")
})

test("a merge queue run reuses only a landed candidate's pass, in the same image: not main's own run's, nor one that failed or never landed", async () => {
  const unlanded = mergeQueue()
  await unlanded.run("c1")
  assert.equal(await unlanded.run("c4"), "ran", "c1 passed but never landed")

  const failed = mergeQueue()
  await failed.run("c1", { exitCode: 1 })
  failed.land("c1")
  assert.equal(await failed.run("c4"), "ran", "the check failed on c1 (an optional one)")

  const image = mergeQueue()
  await image.run("c1")
  image.land("c1")
  assert.equal(await image.run("c4", { environment: "another image" }), "ran")

  // A step may do less on a push than in the queue.
  const push = mergeQueue()
  push.land("c1")
  await push.run("c1", { queue: false })
  assert.equal(await push.run("c4"), "ran")
})

test("a check that runs a CI.always step runs on every run: no pass counts for it, not even its own commit's", async () => {
  const { run, land } = mergeQueue()
  const command = `${alwaysCheckMarker} node check.mjs a`
  for (const container of [false, true]) {
    assert.equal(await run("c1", { command, container }), "ran")
    land("c1")
    assert.equal(await run("c1", { command, container, queue: false }), "ran", "landing it runs it again")
    assert.equal(await run("c4", { command, container }), "ran")
    assert.equal(await run("c4", { command, container, queue: false }), "ran", "nor main's pass on c1")
  }
})

test("a check's records go to its branch together: all are there before its command starts, and its own before its result leaves", async () => {
  const state = newState(), seen: Array<string> = []
  let going = 0, most = 0, dying = false
  // As an Object with a disk: each write takes a while.
  const write = async (name: string, work: () => Promise<unknown>) => {
    most = Math.max(most, ++going)
    await new Promise(resolve => setTimeout(resolve, 20))
    going--
    if (dying && name === "start") throw Error("The branch's Object was reset")
    await work()
    seen.push(name)
  }
  const slow = new Proxy(state, { get: (target, key) => {
    const value = Reflect.get(target, key, target) as unknown
    if (typeof value !== "function") return value
    return key === "start" || key === "update" || key === "log" ? (...given: ReadonlyArray<unknown>) => write(key, () => value.apply(target, given)) : value.bind(target)
  } })
  const options = { ...branch(state, "main"), coordinator: slow }
  await state.push("c0")
  const run = (name: string, commit: string) => runSuperseded({ ...options, subscribe: listener => options.subscribe(listener).finally(() => seen.push("watch")) }, {
    stepId: "check-a", command: "node check.mjs a", root, cwd: root, run: name, commit, interrupt: async () => {},
    execute: async () => { seen.push("command"); return { exitCode: 0, stdout: "", stderr: "" } },
    readFile: async path => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n"
      : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/check.mjs`, `${root}/a/input.txt`], readDirs: [], writes: [] }),
  })
  await run("run0", "c0")
  seen.push("result")
  assert.deepEqual([...seen.slice(0, 3)].sort(), ["log", "start", "watch"])
  assert.deepEqual([seen[3], [...seen.slice(4, 6)].sort(), seen[6]], ["command", ["log", "update"], "result"])
  assert.equal(most, 2)
  assert.equal((await state.attempt([...await state.storage.list({ prefix: "attempt:" })][0]![0].slice("attempt:".length)))?.state, "passed")

  // Its record didn't make it: the command never starts, and nothing listens on.
  dying = true
  seen.length = 0
  await state.push("c1")
  await assert.rejects(run("run1", "c1"), /was reset/)
  assert.ok(!seen.includes("command"))
  assert.equal(state.listeners.size, 0)
})

// One host has one key, for all its branches.
const answered = { given: async () => ({}), seal: new BranchState(storage()) }
/** A branch whose `deploy` is given what the run's question answered; `push` runs it, and says whether it started. */
const asking = (state: EventedState, name = "main", more: Partial<SupersedeRun> = {}) => {
  const options: SupersedeRun = { ...branch(state, name), ...more, variables: answered }
  return async (run: string, commit: string, answer: string | undefined, { exitCode = 0 }: { readonly exitCode?: number } = {}) => {
    const check = { stepId: "deploy", command: "deploy", cwd: root, run, commit, variables: await sealedVariables(options, [], answer === undefined ? {} : { content: answer }) }
    await state.push(commit)
    if (await reusedResult(options, check)) return "reused"
    let ran = false
    await runSuperseded(options, { ...check, root, interrupt: async () => {}, execute: async () => { ran = true; return { exitCode, stdout: "", stderr: "" } },
      readFile: async (path) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/b/input.txt`], readDirs: [], writes: [] }) })
    return ran ? "ran" : "reused"
  }
}
test("a check that is given an answer is reused only while its last run got the same one, passed or not", async () => {
  const push = asking(newState())
  assert.equal(await push("one", "c1", '"A"'), "ran")
  assert.equal(await push("two", "c1", '"A"'), "reused", "the same commit")
  assert.equal(await push("three", "c2", '"A"'), "reused", "nothing it read changed")
  assert.equal(await push("four", "c2", undefined), "ran", "no answer")
  assert.equal(await push("five", "c2", '"A"'), "ran")
  assert.equal(await push("six", "c2", '"B"', { exitCode: 1 }), "ran", "another answer")
  assert.equal(await push("seven", "c2", '"A"'), "ran", "B got halfway")
  assert.equal(await push("eight", "c2", '"A"'), "reused")
})
test("an answer the host can't compare is never the same one", async () => {
  const state = newState(), options = branch(state, "main")
  assert.deepEqual(await sealedVariables(options, [], { content: '"A"' }), { "answer:content": { secret: false, seen: null } })
  const push = asking(state), check = { stepId: "deploy", command: "deploy", cwd: root, commit: "c1", variables: await sealedVariables(options, [], { content: '"A"' }) }
  await push("one", "c1", '"A"')
  for (const run of ["two", "three"]) {
    let ran = false
    assert.equal(await reusedResult(options, { ...check, run }), undefined)
    await runSuperseded(options, { ...check, run, root, interrupt: async () => {}, execute: async () => { ran = true; return { exitCode: 0, stdout: "", stderr: "" } }, readFile: async () => undefined })
    assert.ok(ran)
  }
})
test("an answer another branch's run got, or the merge queue's, reuses nothing", async () => {
  const main = newState(), queue = newState(), feature = newState()
  assert.equal(await asking(main)("one", "c1", '"A"'), "ran")
  assert.equal(await asking(queue, "queue/main/c1", { protected: true })("two", "c1", '"A"'), "ran")
  const landings = async () => [{ commit: "c1", coordinator: queue }]
  assert.equal(await asking(feature, "feature", { fallback: main, landings })("three", "c1", '"A"'), "ran", "a new branch")
  assert.equal(await asking(newState(), "main", { landedFrom: queue, landings })("four", "c1", '"A"'), "ran", "main, of what its queue landed")
})
test("a running check that was given an answer never counts for a newer commit, whose run asks again", async () => {
  const state = newState(), first = asking(state, "feature"), options = { ...branch(state, "feature"), variables: answered }
  assert.equal(await first("zero", "c1", '"A"'), "ran")
  const check = { stepId: "deploy", command: "deploy again", cwd: root, root, commit: "c1", run: "one", variables: await sealedVariables(options, [], { content: '"A"' }), interrupt: async () => {}, readFile: async () => undefined }
  const running = runSuperseded(options, { ...check, execute: () => new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, stdout: "", stderr: "" }), 200)) })
  await new Promise((resolve) => setTimeout(resolve, 50))
  await state.push("c2")
  await running
  assert.deepEqual((await state.timeline()).filter((line) => line.includes("keeps running for")), [])
})
for (const name of ["main", "feature"]) test(`two runs at once with different answers, on ${name}: each runs the check itself, and the one that started last decides`, async () => {
  const state = newState(), options: SupersedeRun = { ...branch(state, name), variables: answered, ...(name === "main" ? { landed: async () => ["c1"] } : {}) }
  let open = 0, together = 0
  const run = async (id: string, answer: string) => {
    const check = { stepId: "deploy", command: "deploy", cwd: root, run: id, commit: "c1", variables: await sealedVariables(options, [], { content: answer }) }
    await state.push("c1")
    if (await reusedResult(options, check)) return "reused"
    let ran = false
    await runSuperseded(options, { ...check, root, interrupt: async () => {},
      execute: async () => { ran = true; together = Math.max(together, ++open); await new Promise((resolve) => setTimeout(resolve, 150)); open--; return { exitCode: 0, stdout: "", stderr: "" } },
      readFile: async (path) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/b/input.txt`], readDirs: [], writes: [] }) })
    return ran ? "ran" : "reused"
  }
  const nightly = run("nightly", '"A"')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(await Promise.all([nightly, run("push", '"B"')]), ["ran", "ran"])
  if (name === "main") assert.equal(together, 1, "main's take turns: B ships after A")
  assert.equal(await run("next", '"B"'), "reused")
  assert.equal(await run("last", '"A"'), "ran")
})
