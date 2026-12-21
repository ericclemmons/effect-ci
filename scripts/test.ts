// The repository's tests (node --test), whole or as one of n shards:
//
//   node scripts/test.ts            every test file
//   node scripts/test.ts 2/6        the second of six shards
//
// A file runs in a `node --test` process of its own, as `node --test` runs it. A slow file runs
// as up to `maxParts` processes, each with a share of its top-level tests (TEST_PART,
// scripts/test-part). Every top-level test runs in exactly one unit of one shard.
// scripts/test-weights.json holds each file's [wall, CPU] seconds (python3 scripts/test-weigh.py).
// Shards take the units heaviest first, each onto the shard it lengthens least, a shard's length
// being the larger of its CPU over the Container's 4 vCPU and its wall time over the `concurrency`
// slots; a shard runs its units heaviest first.
import { acquire, machineSlots } from "./machine-slots.ts"
import { spawn } from "node:child_process"
// Tests never see the event this run is for (a merge queue's merge_group, GitHub's pull_request):
// a spawned `ci plan`/`ci run` would plan that event's handler instead of a plain push (#842).
import { localRunEnv } from "../packages/ci/src/local-run-env.test-support.ts"
import { globSync, readFileSync } from "node:fs"

export const patterns = [
  "packages/*/src/*.test.ts", "apps/*/src/*.test.ts", "test/apps/*/src/*.test.ts", "scripts/*.test.ts",
  "examples/traced-cache/verification/*.test.ts",
]
const weightsFile = "scripts/test-weights.json"
const unknownWeight: Weight = [2, 1]
const vcpus = 4
// 4 at once, one per vCPU of a check's Container: at 8 a shard peaked at 1.9–3.4 GiB in the
// Container's 4 GiB, and a flaky run costs more than a slower shard.
const concurrency = Number(process.env.TEST_CONCURRENCY ?? 4)
/** A file slower than this many seconds splits into parts of about this long. */
const partSeconds = 8
const maxParts = 6
const unitTimeoutSeconds = 300

export const files = (): string[] => patterns.flatMap(pattern => globSync(pattern)).sort()

/** [wall, CPU] seconds. */
export type Weight = readonly [wall: number, cpu: number]
export interface Unit { readonly file: string; readonly part?: string; readonly weight: Weight }
const cost = ([wall, cpu]: Weight) => Math.max(cpu / vcpus, wall / concurrency)

/** How many top-level tests a file declares, at least (a part needs one to run); a loop that declares them, any number. */
const topLevel = (file: string) => {
  const source = readFileSync(file, "utf8")
  if (/^for \(.*\)\s*(?:\{\s*)?(?:test|it|describe|suite)\(/m.test(source)) return Infinity
  return source.match(/^(?:test|it|describe|suite)\(/gm)?.length ?? 1
}

export const units = (all: ReadonlyArray<string>, weights: Readonly<Record<string, Weight>>,
  declared: (file: string) => number = topLevel): Unit[] => all.flatMap(file => {
  const weight = weights[file] ?? unknownWeight
  const parts = Math.max(1, Math.min(maxParts, Math.ceil(weight[0] / partSeconds), declared(file)))
  return parts === 1 ? [{ file, weight }]
    : Array.from({ length: parts }, (_, index) => ({ file, part: `${index + 1}/${parts}`, weight: [weight[0] / parts, weight[1] / parts] as const }))
})

/** Longest-processing-time-first: each unit, heaviest first, onto the shard it lengthens least. */
export const shard = (all: ReadonlyArray<Unit>, count: number): Unit[][] => {
  const shards = Array.from({ length: count }, () => ({ wall: 0, cpu: 0, units: [] as Unit[] }))
  const order = (a: Unit, b: Unit) => cost(b.weight) - cost(a.weight) || a.file.localeCompare(b.file) || (a.part ?? "").localeCompare(b.part ?? "")
  for (const unit of [...all].sort(order)) {
    const after = (entry: typeof shards[number]) => Math.max(cost([entry.wall + unit.weight[0], entry.cpu + unit.weight[1]]), unit.weight[0])
    const best = shards.reduce((min, next) => after(next) < after(min) ? next : min)
    best.wall += unit.weight[0]
    best.cpu += unit.weight[1]
    best.units.push(unit)
  }
  return shards.map(entry => entry.units)
}

const readWeights = (): Record<string, Weight> => {
  try { return JSON.parse(readFileSync(weightsFile, "utf8")) } catch { return {} }
}

const register = new URL("./test-part/register.ts", import.meta.url).pathname

/** Failed units' output, printed after the shard's summary so a tail-truncated log still shows it. */
const failures: Array<string> = []

/** One unit's `node --test`, in a machine slot; its output shows when it fails. */
const run = async (unit: Unit) => {
  const release = await acquire()
  try { return await spawnUnit(unit) } finally { release() }
}

const spawnUnit = (unit: Unit) => new Promise<boolean>(resolve => {
  const started = Date.now()
  const child = spawn(process.execPath, [...(unit.part ? ["--import", register] : []), "--test", unit.file], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...localRunEnv(), ...(unit.part ? { TEST_PART: unit.part } : {}) },
  })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { output += chunk })
  // A process that outlives its tests (a handle left open) fails here rather than hanging the shard.
  const deadline = setTimeout(() => { output += `\n[killed: still running after ${unitTimeoutSeconds} s]`; child.kill("SIGKILL") }, unitTimeoutSeconds * 1000)
  child.on("close", status => {
    clearTimeout(deadline)
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    const name = `${unit.file}${unit.part ? ` (part ${unit.part})` : ""}`
    process.stdout.write(status === 0 ? `✔ ${name} ${seconds} s\n` : `✖ ${name} failed (${status}) in ${seconds} s\n`)
    if (status !== 0) failures.push(`── ${name}\n${output.slice(-6000)}`)
    resolve(status === 0)
  })
})

const pool = async <T>(items: ReadonlyArray<T>, size: number, work: (item: T) => Promise<boolean>) => {
  const queue = [...items]
  const results = await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    let ok = true
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) if (!(await work(item))) ok = false
    return ok
  }))
  return !results.includes(false)
}

if (import.meta.main) {
  const argument = process.argv[2]
  const match = argument?.match(/^(\d+)\/(\d+)$/)
  if (argument && !match) throw new Error(`usage: node scripts/test.ts [<i>/<n>], not ${argument}`)
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [1, 1]
  if (index < 1 || index > count) throw new Error(`no shard ${index} of ${count}`)
  const selected = shard(units(files(), readWeights()), count)[index - 1]!
  const started = Date.now()
  console.log(`test shard ${index}/${count}: ${selected.length} units, ${concurrency} at once (${machineSlots} on this machine across shards)`)
  const ok = await pool(selected, concurrency, run)
  for (const failure of failures) console.log(failure)
  console.log(`test shard ${index}/${count}: ${ok ? "passed" : "failed"} in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  if (!ok) process.exitCode = 1
}
