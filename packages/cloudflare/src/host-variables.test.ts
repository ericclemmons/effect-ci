// A pass counts for another run only when the host gives that run the same values of the variables the
// check read. The real CLI runs each check and reports the names; the host hashes the values.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, installTracePath, reusedResult, runSuperseded, sealedVariables, traceLimit, type SupersedeRun } from "./branch-supersede.ts"

const bin = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href

const storage = () => {
  const values = new Map<string, unknown>()
  return { values, api: {
    get: async (key: string) => values.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry))
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0] }
}

test("a pass is reused only for a run given the same variables, and no value leaves the host", { timeout: 120_000 }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-host-variables-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, "project"), home = join(base, "home"), tracer = join(base, "tracer")
  mkdirSync(join(root, ".agents"), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "host-variables", private: true, type: "module" }))
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
export const check = CI.step("check", function* () {
  const w = yield* CI.workspace
  yield* CI.env("GITHUB_REF")
  if (process.env.ASKS_COMMIT) yield* CI.env("EFFECT_CI_REVISION")
  if (process.env.EFFECT_CI_ENV) yield* CI.env("TOKEN")
  yield* w.exec('echo "ref=$GITHUB_REF"')
})
export default CI.workflow("w", function* () { yield* check })\n`)
  // What it read is known only in a Git checkout.
  writeFileSync(join(root, ".gitignore"), ".effect-ci\n")
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0)
  // Stands in for effect-ci-trace: this test is about variables, so one file read is enough.
  writeFileSync(tracer, `#!/bin/sh\n[ "$1" != --end-leftovers ] || shift; out=$1; shift; "$@"; code=$?\nprintf '{"exitCode":%s,"incomplete":null,"reads":["${root}/package.json"],"readDirs":[],"writes":[]}' $code > "$out"; exit $code\n`, { mode: 0o755 })

  const branch = storage(), sealed = storage()
  const state = new BranchState(branch.api), seal = new BranchState(sealed.api)
  let executed = 0
  const reports: string[] = []
  const run = async (name: string, plain: Record<string, string>, secrets: Record<string, string>, { report = true, wait = true, names = ["TOKEN"] } = {}) => {
    const options: SupersedeRun = {
      coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "main", protected: true, environment: "image", tracer,
      changes: async (from, to) => Supersede.changesOf(from, to, []),
      variables: {
        given: async names => Object.fromEntries(names.map(name => [name, secrets[name] ?? null])),
        plain: async () => plain, seal },
      subscribe: async () => async () => {},
    }
    const check = { stepId: "check", command: `${process.execPath} ${bin} run --format=text`, root, cwd: root, run: name, commit: name, variables: await sealedVariables(options, names) }
    return !wait ? reusedResult(options, check) : runSuperseded(options, { ...check,
      execute: async command => {
        executed++
        rmSync(join(root, ".effect-ci"), { recursive: true, force: true })
        const result = spawnSync("sh", ["-c", command.replaceAll(installTracePath, join(base, "no-install"))], { cwd: root, encoding: "utf8",
          env: { PATH: process.env.PATH!, HOME: home, ...plain, ...secrets, EFFECT_CI_ENV: Object.keys(secrets).join(",") } as unknown as NodeJS.ProcessEnv })
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
      },
      readFile: async path => {
        const file = join(root, path)
        if (!existsSync(file) || (!report && path.includes("variables-"))) return undefined
        if (path.includes("variables-")) reports.push(readFileSync(file, "utf8"))
        return readFileSync(file, "utf8")
      },
      interrupt: async () => {} })
  }
  const ran = async (...args: Parameters<typeof run>) => {
    const before = executed, result = await run(...args)
    assert.equal(result?.exitCode, 0, result?.stdout ?? "no result")
    return executed > before
  }
  const plain = { GITHUB_REF: "refs/heads/private-branch-value" }, secret = { TOKEN: "secret-token-value-1" }
  assert.equal(await ran("r1", plain, secret), true)
  assert.deepEqual(reports, ['["GITHUB_REF"]'])
  assert.equal(await ran("r2", plain, secret), false, "the same values")
  assert.equal(await ran("r3", { ...plain, OTHER: "x" }, secret), false, "an undeclared variable is no input")
  assert.equal(await run("r4", plain, { TOKEN: "secret-token-value-2" }, { wait: false }), undefined, "a changed secret")
  assert.equal((await run("r3", plain, secret, { wait: false }))?.exitCode, 0)
  assert.equal(await run("r4", { GITHUB_REF: "refs/heads/other" }, secret, { wait: false }), undefined, "another value starts a Container")
  assert.equal(await run("r4", plain, {}, { wait: false }), undefined, "a secret it isn't given")
  assert.equal(await ran("r4", { GITHUB_REF: "refs/heads/other" }, secret), true, "another value")
  assert.equal(await ran("r5", {}, secret), true, "unset")
  assert.equal(await ran("r6", {}, secret), false, "still unset")
  assert.equal(await ran("r7", plain, secret, { report: false }), true)
  assert.equal(await ran("r8", plain, secret), true, "a pass that didn't say what it read counts for no other run")

  // The commit's name is the same answer for any commit, unless what it does may ship under it.
  const asks = (revision: string) => ({ ...plain, ASKS_COMMIT: "1", EFFECT_CI_REVISION: revision }), alone = { names: [] }
  assert.equal(await ran("r9", asks("c1"), {}, alone), true)
  assert.equal(await ran("r10", asks("c2"), {}, alone), false, "only the commit's name differs")
  assert.equal(await ran("r11", { ...asks("c2"), GITHUB_REF: "refs/heads/other" }, {}, alone), true, "the branch too")
  assert.equal(await ran("r12", asks("c1"), secret), true)
  assert.equal(await ran("r13", asks("c2"), secret), true, "with a secret")

  // Names and keyed hashes in the branch's records; the key only in its own Object.
  const records = JSON.stringify([...branch.values].map(([name, value]) =>
    [name, name.startsWith("attempt:") ? { ...value as object, result: undefined } : value]))
  assert.match(records, /"GITHUB_REF":\{"secret":false,"seen":"[0-9a-f]{64}"\}/)
  assert.match(records, /"TOKEN":\{"secret":true,"seen":"[0-9a-f]{64}"\}/)
  for (const value of ["private-branch-value", "secret-token-value", String(sealed.values.get("variableKey"))]) assert.ok(!records.includes(value), value)
  const logged = (await state.timeline()).join("\n")
  assert.match(logged, /changed 'GITHUB_REF'/)
  assert.doesNotMatch(logged, /[0-9a-f]{64}|private-branch-value/)
})

// The real CLI under the real tracer, as a host starts it: the step's commands lose every variable but the tracer's own, so
// what a program two processes down reads must still count. One linked statically only the tracer's seccomp filter sees.
test("a host's step gets no undeclared variable, and a file a grandchild reads still runs the check again", { timeout: 180_000, skip: !traceBinary() ? "no tracer here" : process.platform === "linux" && spawnSync("cc", ["--version"]).error ? "no C compiler here" : false }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-step-environment-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, "project"), home = join(base, "home"), cli = join(base, "cli"), fixed = process.platform === "linux"
  mkdirSync(join(root, ".agents"), { recursive: true }); mkdirSync(home); mkdirSync(cli)
  // The helper beside a host's CLI, which looks at the checkout for it.
  writeFileSync(join(cli, "effect-ci"), "", { mode: 0o755 })
  writeFileSync(join(cli, "folder-look-main.js"), `import(${JSON.stringify(new URL("../../ci/src/folder-look-main.ts", import.meta.url).href)})`)
  if (fixed) {
    writeFileSync(join(base, "read.c"), `#include <stdio.h>\nint main(int n, char **v) { FILE *f = fopen(v[1], "r"); int c; if (!f) return 1; while ((c = fgetc(f)) != EOF) putchar(c); return 0; }\n`)
    execFileSync("cc", ["-static", "-o", join(root, "static-read"), join(base, "read.c")])
  }
  const start = (program: string, args: string) => `import { spawnSync } from "node:child_process"\nprocess.exit(spawnSync(${program}, ${args}, { stdio: "inherit" }).status)\n`
  const files = {
    "package.json": JSON.stringify({ name: "step-environment", private: true, type: "module" }), ".gitignore": ".effect-ci\n",
    "package-lock.json": '{"name":"step-environment","lockfileVersion":3,"requires":true,"packages":{"":{"name":"step-environment"}}}\n',
    "child.mjs": start("process.execPath", '["grandchild.mjs"]'), "grandchild.mjs": `import { readFileSync } from "node:fs"\nconsole.log(readFileSync("dynamic.txt", "utf8"), "undeclared:", process.env.API_URL, process.env.EFFECT_CI_HOST_NAME)\n`,
    "static.mjs": start('"./static-read"', '["static.txt"]'), "dynamic.txt": "one", "static.txt": "one", "other.txt": "one",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
export const check = CI.step("check", function* () {
  const w = yield* CI.workspace
  yield* CI.optional(CI.env("TOKEN"))
  yield* w.exec("${process.execPath} child.mjs${fixed ? ` && ${process.execPath} static.mjs` : ""}")
})
export default CI.workflow("w", function* () { yield* check })\n`,
  }
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim()
  const commit = (path?: string) => { if (path) writeFileSync(join(root, path), `two ${path}`); git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD") }
  git("init", "-q", "-b", "main")
  const state = new BranchState(storage().api), seal = new BranchState(storage().api)
  let executed = 0
  const push = async (revision: string, secrets: Readonly<Record<string, string>> = {}, given: Readonly<Record<string, string>> = {}) => {
    const options: SupersedeRun = { coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "main", protected: true, environment: "image", tracer: traceBinary()!,
      changes: async (from, to) => Supersede.commitChanges(root, from, to),
      variables: { given: async names => Object.fromEntries(names.map(name => [name, secrets[name] ?? null])), plain: async () => given, seal }, subscribe: async () => async () => {} }
    const check = { stepId: "check", command: `${process.execPath} ${bin} run --format=text`, root, cwd: root, run: `run ${executed} ${revision}`, commit: revision, variables: await sealedVariables(options, ["TOKEN"]) }
    const before = executed
    const result = await runSuperseded(options, { ...check, interrupt: async () => {},
      execute: async command => {
        executed++
        rmSync(join(root, ".effect-ci"), { recursive: true, force: true })
        const { status, stdout, stderr } = spawnSync("sh", ["-c", command.replaceAll(installTracePath, join(base, "no-install"))], { cwd: root, encoding: "utf8",
          env: { PATH: `${cli}:${process.env.PATH}`, HOME: home, EFFECT_CI_HOST_WORKSPACE: "1", ...given, ...secrets, ...(secrets.TOKEN ? { EFFECT_CI_ENV: "TOKEN" } : { EFFECT_CI_ENV_UNSET: "TOKEN" }) } as unknown as NodeJS.ProcessEnv })
        return { exitCode: status ?? 1, stdout, stderr }
      },
      readFile: async path => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined })
    assert.equal(result.exitCode, 0, result.stdout + result.stderr)
    return { ran: executed > before, output: result.stdout + result.stderr }
  }
  const first = await push(commit(), {}, { API_URL: "https://one.example", EFFECT_CI_HOST_NAME: "one" })
  assert.match(first.output, /one undeclared: undefined undefined/)
  const logged = async () => (await state.timeline()).join("\n")
  assert.equal((await push(commit("other.txt"), {}, { API_URL: "https://two.example", EFFECT_CI_HOST_NAME: "two" })).ran, false, await logged())
  assert.equal((await push(commit("dynamic.txt"))).ran, true, "a dynamic grandchild read it")
  if (fixed) assert.equal((await push(commit("static.txt"))).ran, true, "a static grandchild read it")
  const last = git("rev-parse", "HEAD")
  assert.equal((await push(last)).ran, false, await logged())
  assert.equal((await push(last, { TOKEN: "made-up-token" })).ran, true, "an optional name somebody set")
  assert.equal((await push(last, { TOKEN: "made-up-token" })).ran, false)
  assert.equal((await push(last)).ran, true, "and took away")
})

// The host compares the files of steps that share a folder. The CLI's own look would make every file an input of the check.
// EFFECT_CI_INSTALLED: the folder of the `effect-ci` command of an installed package (effect-ci's package.test.ts).
const installedCli = process.env.EFFECT_CI_INSTALLED
test("a check whose steps share a folder is reused after a change to a file none of them read", { timeout: 180_000, skip: !traceBinary() && "no tracer here" }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-shared-reuse-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, "project"), home = join(base, "home"), cli = installedCli ?? join(base, "cli")
  for (const folder of [join(root, ".agents"), home, ...(installedCli ? [] : [cli])]) mkdirSync(folder, { recursive: true })
  // The host's CLI in its Container, with the helper beside it.
  if (!installedCli) writeFileSync(join(cli, "effect-ci"), "", { mode: 0o755 })
  if (!installedCli) for (const [name, file] of [["check-reads-main", "./check-reads-main.ts"], ["folder-look-main", "../../ci/src/folder-look-main.ts"]] as const)
    writeFileSync(join(cli, `${name}.js`), `import(${JSON.stringify(new URL(file, import.meta.url).href)})`)
  for (const [path, text] of Object.entries({
    "package.json": JSON.stringify({ name: "shared-reuse", private: true, type: "module" }), ".gitignore": ".effect-ci\ndist*\n", "input.txt": "one", "other.txt": "one",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(installedCli ? "effect-ci" : ci)}
const step = (id: string, command: string) => CI.step(id, function* () { const w = yield* CI.workspace; return yield* w.exec(command) })
const build = step("build", "cat input.txt > dist-build"), lint = step("lint", "echo linted > dist-lint")
export const check = CI.step("check", function* () { yield* CI.all([build, lint]); yield* CI.step("deploy", function* () { const w = yield* build; yield* w.exec("cat dist-build") }) })
export default CI.workflow("w", function* () { yield* check })\n` })) writeFileSync(join(root, path), text)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim()
  // Each check starts in a fresh checkout.
  const commit = (path?: string) => { if (path) { git("clean", "-fdxq"); writeFileSync(join(root, path), `two ${path}`) } git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD") }
  git("init", "-q", "-b", "main")
  const state = new BranchState(storage().api)
  let executed = 0, output = ""
  const push = async (revision: string) => {
    const before = executed
    const result = await runSuperseded({ coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "main", protected: true, environment: "image", tracer: traceBinary()!,
      changes: async (from, to) => Supersede.commitChanges(root, from, to), subscribe: async () => async () => {} }, {
      stepId: "check", command: `${installedCli ? "effect-ci" : `${process.execPath} ${bin}`} run --format=text`, root, cwd: root, run: revision, commit: revision, interrupt: async () => {},
      execute: async command => {
        executed++
        const { status, stdout, stderr } = spawnSync("sh", ["-c", command.replaceAll(installTracePath, join(base, "no-install"))], { cwd: root, encoding: "utf8",
          env: { PATH: `${cli}:${process.env.PATH}`, HOME: home, TMPDIR: base, EFFECT_CI_HOST_WORKSPACE: "1" } as unknown as NodeJS.ProcessEnv })
        return { exitCode: status ?? 1, stdout, stderr }
      },
      readFile: async path => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined })
    output = result.stdout + result.stderr
    assert.equal(result.exitCode, 0, output)
    return executed > before
  }
  assert.equal(await push(commit()), true)
  assert.match(output, /lint/)
  assert.ok(!output.includes(CIInternal.noHelper), output)
  const said = async () => (await state.timeline()).join("\n")
  assert.equal(await push(commit("other.txt")), false, `an unrelated file\n${await said()}`)
  assert.equal(await push(commit("new.txt")), false, `a new file\n${await said()}`)
  assert.equal(await push(commit("input.txt")), true, "what the build read")
  assert.deepEqual(readdirSync(base).filter(name => name.startsWith("tmp.")), [], "the helper's folder is gone")
})
test("a host's CLI without its helper says so", { timeout: 60_000, skip: !traceBinary() && "no tracer here" }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-no-helper-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), '{"name":"no-helper","private":true,"type":"module"}')
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const step = (id: string) => CI.step(id, function* () { yield* (yield* CI.workspace).exec("true") })
export default CI.workflow("w", function* () { yield* step("a"); yield* step("b") })\n`)
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0)
  const { stderr } = spawnSync(traceBinary()!, [join(root, "trace.json"), process.execPath, bin, "run", "--format=text"], { cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH!, HOME: root, EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_TRACED: "1" } as unknown as NodeJS.ProcessEnv })
  assert.ok(stderr.includes(CIInternal.noHelper), stderr)
})

// Live on 2026-12-22: reading back what a check and its install read took the Object over its 128 MB, at every check's end.
test("a check that read too many files to compare passes with its own exit code, is never read back, and counts for no other commit", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-large-trace-"))), tracer = join(root, "tracer")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0)
  assert.equal(spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "one", "--allow-empty"]).status, 0)
  // $SIZE bytes of paths.
  writeFileSync(tracer, `#!/bin/sh\n[ "$1" != --end-leftovers ] || shift; out=$1; shift; "$@"; code=$?\n${process.execPath} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ exitCode: +process.argv[2], incomplete: null, reads: ["${root}/store/v1/" + "a".repeat(+process.env.SIZE)], readDirs: [], writes: [] }))' "$out" $code; exit $code\n`, { mode: 0o755 })
  let ran = 0, crash = false, died = false
  const state = new BranchState(storage().api)
  /** Every run is of a commit of its own, and no commit changes a file. */
  const run = (name: string, size: number, command: string) => runSuperseded({
    coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "main", protected: true, environment: "image", tracer,
    changes: async (from, to) => Supersede.changesOf(from, to, []), subscribe: async () => async () => {},
  }, { stepId: "check", command, root, cwd: root, run: name, commit: name,
    execute: async text => {
      ran++
      // Without the CLI of the host these tests may run on: it would sum the record up.
      const result = spawnSync("sh", ["-c", text.replaceAll(installTracePath, join(root, "no-install")).replaceAll("command -v effect-ci", "command -v no-cli")], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, SIZE: String(size) } as unknown as NodeJS.ProcessEnv })
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
    },
    readFile: async path => {
      if (crash) { died = true; await new Promise(() => {}) }
      const file = join(root, path), text = existsSync(file) ? readFileSync(file, "utf8") : undefined
      assert.ok((text ?? "").length < traceLimit, "read back")
      return text
    },
    interrupt: async () => {} })
  assert.deepEqual(await run("r1", traceLimit, "echo ok"), { exitCode: 0, stdout: "ok\n", stderr: "effect-ci: it and its install read or wrote 1 files, most in store/v1, more than a record holds: it runs again on every push\n" })
  assert.equal((await run("r2", traceLimit, "echo ok")).exitCode, 0)
  assert.equal(ran, 2, "its pass counts for no other commit")
  assert.equal((await run("r3", traceLimit, "exit 7")).exitCode, 7)
  assert.match((await state.timeline()).join("\n"), /passed untraced: it and its install read or wrote 1 files, most in store\/v1, more than a record holds/)
  rmSync(join(root, ".effect-ci"), { recursive: true })
  await run("r4", 100, "echo small")
  ran = 0
  await run("r5", 100, "echo small")
  assert.equal(ran, 0, "a small one's pass does")

  // The host dies between the command's end and what it read: the pass is this run's alone.
  crash = true
  void run("r6", 100, "echo crash")
  while (!died) await new Promise(resolve => setTimeout(resolve, 10))
  crash = false
  await state.ended("r6")
  ran = 0
  assert.equal((await run("r7", 100, "echo crash")).stdout, "crash\n")
  assert.equal(ran, 1, "another run runs it")
})
