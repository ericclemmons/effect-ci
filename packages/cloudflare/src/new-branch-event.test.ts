// A check that does less on main never stands in for a new branch, however it learns which branch it is
// on. The real CLI runs it, as on a host; the branch looks at main's records first (`mainResult`).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import * as Supersede from "@effect-ci/ci/supersede"
import { BranchState, branchSupersede, installTracePath, reusedResult, runSuperseded, type SupersedeRun } from "./branch-supersede.ts"

const bin = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href

const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)) },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}

/** A project whose `verify` step is `body`, and how a host runs it; undefined when another pass stood in for it. */
const project = (t: TestContext, body: string) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-new-branch-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, "project"), home = join(base, "home"), tracer = join(base, "tracer")
  mkdirSync(join(root, ".agents"), { recursive: true }); mkdirSync(home)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "new-branch", private: true, type: "module" }))
  writeFileSync(join(root, ".gitignore"), ".effect-ci\n")
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const quick = CI.step("quick", function* () { yield* (yield* CI.workspace).exec("echo quick") })
export const verify = CI.step("verify", function* () { const w = yield* CI.workspace; ${body} })
export default CI.workflow("w", function* () { yield* verify })\n`)
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0)
  // Stands in for effect-ci-trace: this test is about the event, so one file read is enough.
  writeFileSync(tracer, `#!/bin/sh\n[ "$1" != --end-leftovers ] || shift; out=$1; shift; "$@"; code=$?\nprintf '{"exitCode":%s,"incomplete":null,"reads":["${root}/package.json"],"readDirs":[],"writes":[]}' $code > "$out"; exit $code\n`, { mode: 0o755 })

  const objects = new Map<string, BranchState>(), seal = new BranchState(storage())
  const namespace = { getByName: (id: string) => objects.get(id) ?? objects.set(id, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(id)! } as unknown as DurableObjectNamespace
  return async ({ run, commit, ref, plain, queue, landings, pushed, landedFirst }: { readonly run: string; readonly commit: string; readonly ref: string | undefined; readonly plain: Readonly<Record<string, string>>
    readonly queue?: { readonly base: string }; readonly landings?: () => Promise<ReadonlyArray<string>>; readonly landedFirst?: boolean; readonly pushed?: () => Promise<{ readonly branch: string; readonly runs: ReadonlyArray<string> }> }) => {
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "r", ref, revision: commit, defaultBranch: "main", environment: "image", tracer, ...(queue ? { queue } : {}), ...(landings ? { landings } : {}), ...(pushed ? { pushed } : {}), ...(landedFirst ? { landedFirst } : {}),
      mainRun: async run => run === "main", variables: { given: async () => ({}), plain: async () => plain, seal }, changes: async (from, to) => Supersede.changesOf(from, to, []) })!, subscribe: async () => async () => {} }
    const check = { stepId: "verify", command: `${process.execPath} ${bin} run verify --format=text`, root, cwd: root, run, commit }
    if (await reusedResult(options, check)) return undefined
    return runSuperseded(options, { ...check, interrupt: async () => {},
      execute: async command => {
        rmSync(join(root, ".effect-ci"), { recursive: true, force: true })
        const done = spawnSync("sh", ["-c", command.replaceAll(installTracePath, join(base, "no-install"))], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: home, ...plain } as unknown as NodeJS.ProcessEnv })
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
      },
      readFile: async path => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined })
  }
}

const quickOnMain = (isMain: string) => `yield* w.exec(${isMain} ? "echo quick" : "echo full")`
for (const [name, body, onMain, onBranch] of [
  ["reads the event in its body", `const event = yield* CI.WorkflowEvent; ${quickOnMain('event.ref === "refs/heads/main"')}`, "quick", "full"],
  ["only asks whether the event has a field", `const event = yield* CI.WorkflowEvent; ${quickOnMain('!Object.hasOwn(event, "base")')}`, "quick", "quick"],
  ["runs a step only on main", `yield* quick.pipe(CI.when(CI.Condition.ref("refs/heads/main"))); yield* w.exec("echo rest")`, "rest", "rest"],
  ["gives a command GITHUB_REF", `yield* CI.env("GITHUB_REF"); yield* w.exec('[ "$GITHUB_REF" = refs/heads/main ] && echo quick || echo full')`, "quick", "full"],
  // Hidden from both, so it does the same on both: the pass is of the same thing.
  ["reads GITHUB_REF without asking for it", quickOnMain('process.env.GITHUB_REF === "refs/heads/main"'), "full", undefined],
  ["runs a command that reads it without asking", `yield* w.exec('[ "$GITHUB_REF" = refs/heads/main ] && echo quick || echo full')`, "full", undefined],
] as const) test(`a new branch and a check that ${name}`, { timeout: 120_000 }, async t => {
  const check = project(t, body)
  /** What the check printed on `branch`. */
  const push = async (branch: string, commit: string) => {
    const ref = `refs/heads/${branch}`, result = await check({ run: branch, commit, ref, plain: { GITHUB_REF: ref, EFFECT_CI_EVENT: "push", EFFECT_CI_REVISION: commit } })
    if (result) assert.equal(result.exitCode, 0, result.stdout + result.stderr)
    return result?.stdout
  }
  assert.match(await push("main", "c1") ?? "", new RegExp(`^.*\\b${onMain}$`, "m"))
  const branch = await push("feature", "c2")
  if (onBranch) assert.match(branch ?? "main's pass stood in", new RegExp(`^.*\\b${onBranch}$`, "m"))
  else assert.equal(branch, undefined)
})

// The queue's next commit always has another event: a check that asks for it never passes on a landed commit's record.
for (const [name, body] of [
  ["asks for the event", 'const event = yield* CI.WorkflowEvent; yield* w.exec(JSON.stringify(event).includes("bbbb") ? "exit 1" : "echo approved")'],
  ["gives a command the payload", `yield* CI.env("EFFECT_CI_EVENT_PAYLOAD"); yield* w.exec('case "$EFFECT_CI_EVENT_PAYLOAD" in *bbbb*) exit 1;; *aaaa*) ;; *) exit 9;; esac')`],
] as const) test(`the queue's next commit and a check that ${name}`, { timeout: 120_000 }, async t => {
  const refused = "b".repeat(40), first = "a".repeat(40)
  const run = project(t, body)
  const queued = (commit: string, landed: ReadonlyArray<string>) => run({ run: commit, commit, ref: undefined, queue: { base: "main" }, landings: async () => landed, plain: {
    EFFECT_CI_EVENT: "merge_group", EFFECT_CI_REVISION: commit, EFFECT_CI_EVENT_PAYLOAD: JSON.stringify({ merge_group: { base_ref: "refs/heads/main", head_sha: commit } }) } })
  assert.equal((await queued(first, []))?.exitCode, 0)
  assert.equal((await queued(refused, [first]))?.exitCode, 1, "refused, not passed on the landed commit's record")
})

// The queue looks at its own commit's push first (`pushedResult`), and the queue's event has a `base` a push doesn't.
for (const [name, looks] of [["reads a field", "event.base"], ["asks whether it has one", '"base" in event'], ["asks for its own fields", 'Object.hasOwn(event, "base")'], ["looks at a field's descriptor", 'Object.getOwnPropertyDescriptor(event, "base")']] as const)
  test(`the queue runs a check that ${name} of the event, though the commit's push passed it`, { timeout: 120_000 }, async t => {
    const run = project(t, `const event = yield* CI.WorkflowEvent; yield* w.exec(${looks} ? "echo full" : "echo quick")`), commit = "a".repeat(40)
    const pushed = await run({ run: "push", commit, ref: "refs/heads/feature", plain: { GITHUB_REF: "refs/heads/feature", EFFECT_CI_EVENT: "push", EFFECT_CI_REVISION: commit } })
    assert.match(pushed?.stdout ?? "", /^.*\bquick$/m)
    const queued = await run({ run: "queue", commit, ref: undefined, queue: { base: "main" }, pushed: async () => ({ branch: "feature", runs: ["push"] }), plain: {
      EFFECT_CI_EVENT: "merge_group", EFFECT_CI_REVISION: commit, EFFECT_CI_EVENT_PAYLOAD: JSON.stringify({ merge_group: { base_ref: "refs/heads/main", head_sha: commit } }) } })
    assert.match(queued?.stdout ?? "the push's pass stood in", /^.*\bfull$/m)
  })

// Without `CI.mergeQueue` no queue ran for the commit, so the default branch's own run asks what the queue would have.
for (const [name, body, onMain] of [["the same on both", `yield* w.exec("echo same")`, undefined], ["reads the branch's name", `const event = yield* CI.WorkflowEvent; ${quickOnMain('event.ref === "refs/heads/main"')}`, "quick"]] as const)
  test(`main's run of a commit that landed first takes its branch's pass of a check that ${onMain ? `doesn't: it ${name}` : `does ${name}`}`, { timeout: 120_000 }, async t => {
    const run = project(t, body), commit = "a".repeat(40), on = (branch: string) => ({ GITHUB_REF: `refs/heads/${branch}`, EFFECT_CI_EVENT: "push", EFFECT_CI_REVISION: commit })
    await run({ run: "push", commit, ref: "refs/heads/feature", plain: on("feature") })
    const main = await run({ run: "main", commit, ref: "refs/heads/main", landedFirst: true, plain: on("main") })
    if (onMain) assert.match(main?.stdout ?? "the branch's pass stood in", new RegExp(`^.*\\b${onMain}$`, "m"))
    else assert.equal(main, undefined)
  })
