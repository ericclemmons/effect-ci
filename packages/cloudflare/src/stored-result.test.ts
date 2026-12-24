// A deploy's Object dies at a chosen point; its Container runs on, or is gone too. The Object's own launch code, the
// branch's own records, and real shells: storage and the Container are simulated.
import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { BranchState, installTracePath, type CheckVariables } from "./branch-supersede.ts"
import type { CheckLaunch, CheckOutcome } from "./check-launch.ts"

registerHooks({ resolve: (name, context, next) => name === "cloudflare:workers"
  ? { url: "data:text/javascript,export const tracing={startSpan:()=>({spanContext(){},setAttribute(){},end(){}}),withActiveSpan:(_,work)=>work()};export class DurableObject{constructor(c,e){this.ctx=c;this.env=e}};export class WorkerEntrypoint{};export class WorkflowEntrypoint{};export class RpcTarget{};export const env={};export const exports={}", shortCircuit: true }
  : next(name, context) })
const { WorkspaceContainer } = await import("./index.ts")
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const never = () => new Promise<never>(() => {})

const storage = (values = new Map<string, unknown>()) => ({
  get: async (key: string) => structuredClone(values.get(key)),
  put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)) },
  delete: async (keys: string | string[]) => { for (const key of [keys].flat()) values.delete(key) },
  list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => [name, structuredClone(value)])),
  getAlarm: async () => null, setAlarm: async () => {}, sync: async () => {},
})

/** A branch where c2 landed after c1, and what each deploy shipped. */
const world = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-stored-"))), repo = join(root, "repo"), shipped = join(root, "shipped")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(repo); spawnSync("git", ["init", "-q", repo]); writeFileSync(join(root, "boot"), "boot")
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coordinator: any = Object.assign(new BranchState(storage() as never), { watch: async () => {}, unwatch: async () => {} })
  /** Runs `run`'s deploy of `commit`. Its Object dies before its first operation that includes `dies`, or after `diesAfter` ms. */
  const deploy = async (run: string, commit: string, { command = `printf '${commit} ' >> ${shipped}`, dies, diesAfter, keep = true, variables = { TOKEN: { secret: true, seen: "x" } }, refuses, pushed }: { command?: string; dies?: string; variables?: CheckVariables; refuses?: string; pushed?: string; diesAfter?: number; keep?: boolean } = {}): Promise<CheckOutcome> => {
    const values = new Map<string, unknown>(), children = new Set<ChildProcess>(), sent: CheckOutcome[] = []
    let running = true
    if (pushed) await coordinator.push(pushed)
    const destroy = async () => { running = false; for (const child of children) try { process.kill(-child.pid!, "SIGKILL") } catch { /* it ended */ } }
    const incarnation = (dies?: string) => {
      let dead = false, die = () => {}
      const death = new Promise<void>(resolve => { die = () => { dead = true; resolve() } })
      const alive = async (operation: string) => { if (dies && operation.includes(dies)) die(); if (dead) await never() }
      const watched = (name: string, target: object) => new Proxy(target, { get: (object, key) => async (...args: unknown[]) => {
        await alive(`${name}.${String(key)} ${JSON.stringify(args)}`)
        if (refuses && `${name}.${String(key)} ${JSON.stringify(args)}`.includes(refuses)) throw Error("no answer")
        const result = await (Reflect.get(object, key) as (...args: unknown[]) => unknown).apply(object, args)
        await alive("")
        return result
      } })
      const container = { get running() { return running }, destroy, setInactivityTimeout: async () => {}, exec: async (argv: string[], options: { cwd?: string; env?: object } = {}) => {
        await alive(`exec ${argv.join(" ")}`)
        const [file, ...args] = argv.map(part => part === "/proc/sys/kernel/random/boot_id" ? join(root, "boot") : part.replaceAll(installTracePath, "/none").replaceAll("/tmp/effect-ci-check-", join(root, "capture-")))
        const child = spawn(file!, args, { cwd: options.cwd ?? root, env: { PATH: process.env.PATH, ...options.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] })
        children.add(child)
        const out: Buffer[] = [], err: Buffer[] = [], whole = (parts: Buffer[]) => new Uint8Array(Buffer.concat(parts)).buffer
        child.stdout.on("data", part => out.push(part)); child.stderr.on("data", part => err.push(part))
        const done = new Promise<object>(resolve => child.on("close", code => { children.delete(child); resolve({ exitCode: code ?? 137, stdout: whole(out), stderr: whole(err) }) }))
        return { output: async () => { const output = await done; await alive(""); return output } }
      } }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      class Host extends (WorkspaceContainer as any) {
        async materialize() { if (pushed) await sleep(300) }
        async markMutation() {}
        async checkSupersede() { return { coordinator: watched("branch", coordinator), branch: "main", protected: !pushed, environment: "image", changes: async () => { if (pushed) throw Error("no answer"); return undefined }, landed: async () => ["c2", "c1"] } }
        async notifyRun(_run: string, _type: string, outcome: CheckOutcome) { await alive("notify"); sent.push(outcome) }
      }
      const object = new (Host as unknown as new (state: object, environment: object) => { resumed: Promise<void>; launchCheck(launch: CheckLaunch): Promise<void> })(
        { storage: watched("storage", storage(values)), container, id: { toString: () => run }, waitUntil: (work: Promise<unknown>) => { work.catch(() => {}) }, blockConcurrencyWhile: (work: () => unknown) => work(), exports: {} }, {})
      return { object, death, die }
    }
    const launch = { id: run, instance: run, command, cwd: repo, stepId: "deploy", root: repo, supersede: { run, commit, variables, context: null } }
    const heard = async (limit: number) => { for (let waited = 0; !sent.length && waited < limit; waited += 5) await sleep(5) }
    const first = incarnation(dies)
    if (diesAfter) setTimeout(first.die, diesAfter)
    await Promise.race([first.object.launchCheck(launch).then(() => heard(20_000)), first.death])
    if (!sent.length) {
      if (!keep) await destroy()
      const next = incarnation()
      await next.object.resumed
      await next.object.launchCheck(launch)
      await heard(8_000)
    }
    await sleep(20); await destroy(); await coordinator.ended(run)
    assert.equal(sent.length, 1, "its run heard once")
    return sent[0]!
  }
  return { coordinator, deploy, shipped: () => existsSync(shipped) ? readFileSync(shipped, "utf8").trim() : "", capture: (run: string) => join(root, `capture-${run}`) }
}

test("an older commit's deploy never replaces a newer one that passed, whatever its Object died of before the branch knew", { timeout: 120_000 }, async t => {
  for (const [dies, keep] of [["test -f \"$d/boot\"", true], ["storage.sync", true], ["exec test -e", true], ["exec test -e", false], ["branch.update", true], ["branch.update", false], ["\"outcome\"", false], ["notify", false]] as const) {
    const { coordinator, deploy, shipped } = world(t), at = `${dies}, its Container ${keep ? "kept" : "gone"}`
    const newer = await deploy("run2", "c2", { dies, keep }), older = await deploy("run1", "c1")
    if (dies === "storage.sync") assert.equal("neverStarted" in newer, false, "it may have started")
    else {
      assert.equal("exitCode" in newer && newer.exitCode, 0, at)
      assert.deepEqual([shipped(), "exitCode" in older && older.exitCode], ["c2", 130], at)
      const { state, reads, result } = (await coordinator.attempt(`run2\n${[...(await coordinator.storage.list({ prefix: "attempts:" })).keys()].map((key: string) => key.slice("attempts:".length))[0]}`))
      assert.deepEqual([state, reads], ["passed", undefined], at)
      if (dies !== "\"outcome\"" && dies !== "notify") assert.equal(result, undefined, `${at}: counts for no other commit`)
    }
  }
})

test("a deploy whose Object dies before it starts says so, and is tried again; one that may have started isn't", { timeout: 60_000 }, async t => {
  const { deploy, shipped } = world(t)
  const waiting = await deploy("run2", "c2", { dies: "branch.passedFor", keep: false })
  assert.deepEqual([shipped(), "neverStarted" in waiting && waiting.neverStarted], ["", true])
  const started = await deploy("run3", "c2", { diesAfter: 700, command: "sleep 5", keep: false })
  assert.deepEqual(["error" in started, "neverStarted" in started], [true, false])
})

test("a picked-up command whose recording shell was killed is given up at once", { timeout: 60_000 }, async t => {
  const { deploy, capture } = world(t), started = Date.now()
  const outcome = await deploy("run2", "c2", { diesAfter: 800, command: `sleep 1.5; kill -9 $(cat ${capture("run2")}/pid); sleep 30` })
  assert.ok("error" in outcome, JSON.stringify(outcome))
  assert.ok(Date.now() - started < 7_000, String(Date.now() - started))
})

test("a launch reported as never started doesn't start, though its Container was on its way", { timeout: 60_000 }, async t => {
  const { deploy, shipped } = world(t)
  const outcome = await deploy("run2", "c2", { pushed: "c3" })
  assert.equal("neverStarted" in outcome && outcome.neverStarted, true, JSON.stringify(outcome))
  await sleep(600)
  assert.equal(shipped(), "")
})

test("a check that ships nothing tells its run, whether or not its branch can write that down", { timeout: 60_000 }, async t => {
  const { deploy } = world(t)
  const outcome = await deploy("run2", "c2", { variables: {}, refuses: "branch.update" })
  assert.equal("exitCode" in outcome && outcome.exitCode, 0, JSON.stringify(outcome))
})

test("a check's CLI is told the memory its Container has, and no other command is", { timeout: 60_000 }, async t => {
  const { deploy } = world(t), memory = 'echo "mib=$EFFECT_CI_CONTAINER_MIB"'
  const outputs = []
  for (const [run, command] of [["run1", `: EFFECT_CI_HOST_WORKSPACE=1 '$r run'; ${memory}`], ["run2", memory]] as const) {
    const outcome = await deploy(run, "c2", { variables: {}, command })
    outputs.push("stdout" in outcome ? outcome.stdout.trim() : JSON.stringify(outcome))
  }
  assert.deepEqual(outputs, ["mib=12288", "mib="])
})
