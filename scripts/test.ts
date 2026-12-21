// The repository's tests (node --test), whole or as one of n shards:
//
//   node scripts/test.ts            every test file
//   node scripts/test.ts 2/6        the second of six shards
//
// Shards split the files by their measured time (scripts/test-weights.json, seconds per file),
// slowest first, each onto the least-loaded shard, so the shards end close together. Every file
// lands in exactly one shard; a file without a weight counts as `unknownWeight` seconds.
// Refresh the weights with `node scripts/test.ts --weigh` (it runs every file on its own).
import { spawn, spawnSync } from "node:child_process"
import { globSync, readFileSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"

export const patterns = [
  "packages/*/src/*.test.ts", "apps/*/src/*.test.ts", "test/apps/*/src/*.test.ts", "scripts/*.test.ts",
  "examples/traced-cache/verification/*.test.ts",
]
const weightsFile = "scripts/test-weights.json"
const unknownWeight = 2

export const files = (): string[] => patterns.flatMap(pattern => globSync(pattern)).sort()

/** Longest-processing-time-first: each file, slowest first, onto the least-loaded shard. */
export const shard = (all: ReadonlyArray<string>, weights: Readonly<Record<string, number>>, count: number): string[][] => {
  const shards = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }))
  const weight = (file: string) => weights[file] ?? unknownWeight
  for (const file of [...all].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const least = shards.reduce((min, next) => next.load < min.load ? next : min)
    least.load += weight(file)
    least.files.push(file)
  }
  return shards.map(entry => entry.files)
}

const readWeights = (): Record<string, number> => {
  try { return JSON.parse(readFileSync(weightsFile, "utf8")) } catch { return {} }
}

const weigh = async () => {
  const weights: Record<string, number> = {}
  const queue = files()
  await Promise.all(Array.from({ length: availableParallelism() }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const started = Date.now()
      await new Promise(resolve => spawn(process.execPath, ["--test", "--test-reporter=dot", file], { stdio: "ignore" }).on("close", resolve))
      weights[file] = Math.round((Date.now() - started) / 100) / 10
    }
  }))
  writeFileSync(weightsFile, `${JSON.stringify(Object.fromEntries(Object.entries(weights).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`)
}

if (import.meta.main) {
  const argument = process.argv[2]
  if (argument === "--weigh") await weigh()
  else {
    const match = argument?.match(/^(\d+)\/(\d+)$/)
    if (argument && !match) throw new Error(`usage: node scripts/test.ts [<i>/<n> | --weigh], not ${argument}`)
    const [index, count] = match ? [Number(match[1]), Number(match[2])] : [1, 1]
    if (index < 1 || index > count) throw new Error(`no shard ${index} of ${count}`)
    const selected = shard(files(), readWeights(), count)[index - 1]!
    // Most tests wait (on workerd, git, child processes), so run more files than there are CPUs:
    // 8 at once for the 4 vCPU a check's Container has (which may report its host's CPUs instead).
    const concurrency = process.env.TEST_CONCURRENCY ?? "8"
    console.log(`test shard ${index}/${count}: ${selected.length} files, ${concurrency} at once`)
    const result = spawnSync(process.execPath, ["--test", `--test-concurrency=${concurrency}`, ...selected], { stdio: "inherit" })
    process.exitCode = result.status ?? 1
  }
}
