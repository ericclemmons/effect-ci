// Every package's oracles (`test:oracles`), the packages at once, whole or as one of n shards:
//
//   node scripts/oracles.ts         every oracle test
//   node scripts/oracles.ts 2/3     the second of three shards
//   node scripts/oracles.ts traced  the group `oracles` (scripts/test-groups.json), which CI traces
//   node scripts/oracles.ts rest 1/2
//
// A shard runs the tests whose full name hashes to it (scripts/oracle-shard.ts), so even one
// oracle file's tests split between shards, and every test runs in exactly one.
import { spawn } from "node:child_process"
// Tests never see the event this run is for (a merge queue's merge_group, GitHub's pull_request):
// a spawned `ci plan`/`ci run` would plan that event's handler instead of a plain push (#842).
import { localRunEnv } from "../packages/ci/src/local-run-env.test-support.ts"
import { globSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { acquire } from "./machine-slots.ts"
import { groups } from "./test.ts"

const args = process.argv.slice(2), group = args[0] === "traced" || args[0] === "rest" ? args.shift() : undefined, argument = args[0]
if (argument && !/^\d+\/\d+$/.test(argument)) throw new Error(`usage: node scripts/oracles.ts [traced | rest] [<i>/<n>], not ${argument}`)

const packages = globSync("packages/*/package.json")
  .filter(file => {
    const script = JSON.parse(readFileSync(file, "utf8")).scripts?.["test:oracles"]
    // Run as written below, so a package whose oracles run some other way must not be skipped quietly.
    if (script && script !== "vitest run --config vitest.oracle.config.ts") throw new Error(`${file}: test:oracles is ${script}; teach scripts/oracles.ts to run it`)
    return !!script
  })
  .map(dirname)
  .sort()
/** The package's oracle files this run is for; all of them without a group. */
const traced = new Set(groups.oracles)
const chosen = (directory: string) => group === "traced" ? groups.oracles!.filter(file => file.startsWith(`${directory}/`))
  : globSync(`${directory}/src/**/*.oracle.ts`).filter(file => group === undefined || !traced.has(file))

// Each package's run takes a machine slot, shared with test shards on the same machine (scripts/machine-slots.ts).
const run = async (directory: string) => {
  const release = await acquire()
  try { return await runPackage(directory) } finally { release() }
}

const runPackage = (directory: string) => new Promise<boolean>(resolve => {
  const started = Date.now()
  // Each package's `test:oracles`, with 2 Vitest workers: the packages share a 4 vCPU Container,
  // which may report its host's CPUs instead.
  const child = spawn("pnpm", ["exec", "vitest", "run", "--config", "vitest.oracle.config.ts", "--maxWorkers=2", ...chosen(directory).map(file => file.slice(directory.length + 1))], {
    cwd: directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...localRunEnv(), ...(argument ? { ORACLE_SHARD: argument } : {}) },
  })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { output += chunk })
  child.on("close", status => {
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    process.stdout.write(`── ${directory}${argument ? ` (shard ${argument})` : ""}: ${status === 0 ? "passed" : `failed (${status})`} in ${seconds} s\n${output}`)
    resolve(status === 0)
  })
})

const results = await Promise.all(packages.filter(directory => chosen(directory).length > 0).map(run))
if (results.includes(false)) process.exitCode = 1
