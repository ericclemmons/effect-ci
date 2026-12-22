// A pass counts for another run only when the host gives that run the same values of the variables the
// check read. The real CLI runs each check and reports the names; the host hashes the values.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as Supersede from "@effect-ci/ci/supersede"
import { BranchState, installTracePath, reusedResult, runSuperseded, sealedVariables, type SupersedeRun } from "./branch-supersede.ts"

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
  if (process.env.EFFECT_CI_ENV) yield* CI.env("TOKEN")
  yield* w.exec('echo "ref=$GITHUB_REF"')
})
export default CI.workflow("w", function* () { yield* check })\n`)
  // What it read is known only in a Git checkout.
  writeFileSync(join(root, ".gitignore"), ".effect-ci\n")
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0)
  // Stands in for effect-ci-trace: this test is about variables, so one file read is enough.
  writeFileSync(tracer, `#!/bin/sh\nout=$1; shift; "$@"; code=$?\nprintf '{"exitCode":%s,"incomplete":null,"reads":["${root}/package.json"],"readDirs":[],"writes":[]}' $code > "$out"; exit $code\n`, { mode: 0o755 })

  const branch = storage(), sealed = storage()
  const state = new BranchState(branch.api), seal = new BranchState(sealed.api)
  let executed = 0
  const reports: string[] = []
  const run = async (name: string, plain: Record<string, string>, secrets: Record<string, string>, { report = true, wait = true } = {}) => {
    const options: SupersedeRun = {
      coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "main", protected: true, environment: "image", tracer,
      changes: async (from, to) => Supersede.changesOf(from, to, []),
      variables: {
        given: async names => Object.fromEntries(names.map(name => [name, secrets[name] ?? null])),
        plain: async () => plain, seal },
      subscribe: async () => async () => {},
    }
    const check = { stepId: "check", command: `${process.execPath} ${bin} run --format=text`, root, cwd: root, run: name, commit: name, variables: await sealedVariables(options, ["TOKEN"]) }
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
