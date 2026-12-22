// Rewrites scripts/test-weights.json from real runs' test-shard output, for scripts/test.ts to balance
// its shards. A Container's speed varies between runs by up to ~2x, so each unit gets its median:
//
//   cf workflows instances step get <run> --workflow-name <host> --type waitForEvent \\
//     --name 'command:["test 1 of 2",3]:result-1' > run-1.json     (each shard, a few runs)
//   node scripts/test-weigh.ts run-*.json
//
// Files no log mentions keep the weights they have.
import { readFileSync, writeFileSync } from "node:fs"
import { files } from "./test.ts"

const weightsFile = "scripts/test-weights.json"
const weights: Record<string, number[]> = JSON.parse(readFileSync(weightsFile, "utf8"))
/** file -> how it split -> part -> its seconds in each log. */
const seen = new Map<string, Map<number, number[][]>>()
for (const log of process.argv.slice(2)) {
  // The host redacts its own Worker's name, which is `effect-ci` for some hosts.
  const text = readFileSync(log, "utf8").replaceAll("[REDACTED]", "effect-ci")
  for (const [, file, part, parts, seconds] of text.matchAll(/✔ (\S+\.test\.ts)(?: \(part (\d+)\/(\d+)\))? ([\d.]+) s/g)) {
    const splits = seen.get(file!) ?? seen.set(file!, new Map()).get(file!)!
    const count = Number(parts ?? 1)
    const times = splits.get(count) ?? splits.set(count, Array.from({ length: count }, () => [])).get(count)!
    times[Number(part ?? 1) - 1]!.push(Number(seconds))
  }
}
const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  return Math.round((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) * 5) / 10
}
for (const [file, splits] of seen) {
  // The split seen most, with a time for every part.
  const [best] = [...splits.values()].filter(parts => parts.every(times => times.length > 0)).sort((a, b) => b.flat().length / b.length - a.flat().length / a.length)
  if (best) weights[file] = best.map(median)
}
const current = new Set(files())
writeFileSync(weightsFile, `{\n${Object.keys(weights).filter(file => current.has(file)).sort()
  .map(file => `  ${JSON.stringify(file)}: ${JSON.stringify(weights[file])}`).join(",\n")}\n}\n`)
