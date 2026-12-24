// The repository's tests (node --test), whole or as one of n shards:
//
//   node scripts/test.ts            every test file
//   node scripts/test.ts 2/6        the second of six shards
//   node scripts/test.ts small      the group `small` (scripts/test-groups.json)
//   node scripts/test.ts rest 1/2   the first of two shards of every file in no group
//
// A group's check in CI is traced, so it reruns only when something its tests read changed: it holds tests
// that read much the same. The rest runs untraced, on every commit: tests that start Effect CI's own tracer,
// which can't run inside another, or that read the whole repository or its commit. A new file is in the rest
// until someone adds it to a group. A test in the wrong group only costs reruns, or fails there.
//
// A file runs in a `node --test` process of its own, as `node --test` runs it. A slow file runs
// as up to `maxParts` processes, each with a share of its top-level tests (TEST_PART,
// scripts/test-part). Every top-level test runs in exactly one unit of one shard.
// scripts/test-weights.json holds the seconds each file's parts took in real host runs
// (scripts/test-weigh.ts). Shards take the units heaviest first, each onto the shard with the least
// work: `concurrency` slots stay busy until a shard's end, so its length is its work over the slots,
// as long as no unit is longer than that. A shard runs its units heaviest first.
import { acquire, machineSlots } from "./machine-slots.ts"
import { spawn } from "node:child_process"
// Tests never see the event this run is for (a merge queue's merge_group, GitHub's pull_request):
// a spawned `ci plan`/`ci run` would plan that event's handler instead of a plain push (#842).
import { fileURLToPath } from "node:url"
import { checkPlanner } from "../apps/effect-ci/plan-sdk-source.ts"
import { localRunEnv } from "../packages/ci/src/local-run-env.test-support.ts"
import { globSync, readFileSync } from "node:fs"

export const patterns = [
  "packages/*/src/*.test.ts", "apps/*/src/*.test.ts", "test/apps/*/src/*.test.ts", "scripts/*.test.ts",
  "examples/traced-cache/verification/*.test.ts",
]
/** The plan sandbox's SDK is there, built from this checkout: an old one would test the last planner. */
const plannerBuilt = () => { try { checkPlanner(fileURLToPath(new URL("../apps/effect-ci", import.meta.url))); return true } catch { return false } }
const weightsFile = "scripts/test-weights.json"
const unknownSeconds = 2
// 4 at once, one per vCPU of a check's Container: at 8 a shard peaked at 1.9–3.4 GiB in the
// Container's 4 GiB, and a flaky run costs more than a slower shard.
const concurrency = Number(process.env.TEST_CONCURRENCY ?? 4)
/** A file slower than this many seconds splits into parts of about this long. */
const partSeconds = 8
const maxParts = 6
const unitTimeoutSeconds = 300

/** The groups CI runs traced, by name (`oracles`: scripts/oracles.ts). */
export const groups = JSON.parse(readFileSync("scripts/test-groups.json", "utf8")) as Readonly<Record<string, ReadonlyArray<string>>>

export const files = (): string[] => patterns.flatMap(pattern => globSync(pattern)).sort()

/** The seconds of each part a file ran as; one entry for a file that ran whole. */
export type Weight = ReadonlyArray<number>
export interface Unit { readonly file: string; readonly part?: string; readonly seconds: number }

/** How many top-level tests a file declares, at least (a part needs one to run); a loop that declares them, any number. */
const topLevel = (file: string) => {
  const source = readFileSync(file, "utf8")
  if (/^for \(.*\)\s*(?:\{\s*)?(?:test|it|describe|suite)\(/m.test(source)) return Infinity
  return source.match(/^(?:test|it|describe|suite)\(/gm)?.length ?? 1
}

export const units = (all: ReadonlyArray<string>, weights: Readonly<Record<string, Weight>>,
  declared: (file: string) => number = topLevel): Unit[] => all.flatMap(file => {
  const weight = weights[file] ?? [unknownSeconds]
  const total = weight.reduce((sum, seconds) => sum + seconds, 0)
  const parts = Math.max(1, Math.min(maxParts, Math.ceil(total / partSeconds), declared(file)))
  // Parts are uneven (one long test among short ones): use their own times unless the file splits another way now.
  const seconds = (index: number) => weight.length === parts ? weight[index]! : total / parts
  return parts === 1 ? [{ file, seconds: total }]
    : Array.from({ length: parts }, (_, index) => ({ file, part: `${index + 1}/${parts}`, seconds: seconds(index) }))
})

/** Longest-processing-time-first: each unit, heaviest first, onto the shard with the least work. */
export const shard = (all: ReadonlyArray<Unit>, count: number): Unit[][] => {
  const shards = Array.from({ length: count }, () => ({ seconds: 0, units: [] as Unit[] }))
  const order = (a: Unit, b: Unit) => b.seconds - a.seconds || a.file.localeCompare(b.file) || (a.part ?? "").localeCompare(b.part ?? "")
  for (const unit of [...all].sort(order)) {
    const best = shards.reduce((min, next) => next.seconds < min.seconds ? next : min)
    best.seconds += unit.seconds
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
/** Slow files that no one recorded a time for. */
const notes: Array<string> = []
const recorded = new Set(Object.keys(readWeights()))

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
    // A skipped test proved nothing: a green shard names it, and why.
    if (status === 0) for (const line of output.split("\n")) if (/^\s*﹣ /.test(line) && !line.includes("(TEST_PART ")) process.stdout.write(`  ${line.trim()}\n`)
    if (Number(seconds) > 60 && !recorded.has(unit.file)) notes.push(`${unit.file} took ${seconds} s and has no recorded time, so it counted as ${unknownSeconds} s and ran whole: add it to ${weightsFile} (scripts/test-weigh.ts)`)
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
  const args = process.argv.slice(2), name = args[0] && !/^\d/.test(args[0]) ? args.shift() : undefined, argument = args[0]
  const match = argument?.match(/^(\d+)\/(\d+)$/)
  if ((argument && !match) || (name && name !== "rest" && !groups[name])) throw new Error(`usage: node scripts/test.ts [<group> | rest] [<i>/<n>], not ${process.argv.slice(2).join(" ")}`)
  // A group lists no folders and opens no other group's files: a new test elsewhere isn't its input.
  const grouped = new Set(Object.values(groups).flat())
  const chosen = name === "rest" ? files().filter(file => !grouped.has(file)) : name ? [...groups[name]!] : files()
  // The host's own install leaves the plan sandbox's SDK out: it is made from most of packages/, which every
  // check would then depend on. Of the groups, only `apps` has tests that import it.
  if ((name === undefined || name === "rest" || name === "apps") && !plannerBuilt()) await import(new URL("../apps/effect-ci/scripts/plan-sdk.mjs", import.meta.url).href)
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [1, 1]
  if (index < 1 || index > count) throw new Error(`no shard ${index} of ${count}`)
  const selected = shard(units(chosen, readWeights()), count)[index - 1]!
  const started = Date.now()
  console.log(`test shard ${name ? `${name} ` : ""}${index}/${count}: ${selected.length} units, ${concurrency} at once (${machineSlots} on this machine across shards)`)
  const ok = await pool(selected, concurrency, run)
  for (const line of [...notes, ...failures]) console.log(line)
  console.log(`test shard ${name ? `${name} ` : ""}${index}/${count}: ${ok ? "passed" : "failed"} in ${((Date.now() - started) / 1000).toFixed(1)} s${ok ? "" : `: ${failures.map(failure => failure.slice(3, failure.indexOf("\n"))).join(", ")}`}`)
  if (!ok) process.exitCode = 1
}
