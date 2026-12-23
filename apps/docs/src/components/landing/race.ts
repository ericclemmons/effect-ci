// The race's data: one measured file per example and step, written by the measuring script
// (src/data/race/<example>/<step>.json). Nothing here is typed by hand or guessed: a missing
// file is a missing race. Samples only show the shape, so no build that could be published
// takes them: only DOCS_PREVIEW=1 lets them through.
export type Row = { name: string; group: string; start: number; end: number; status: string; how: "ran" | "reused" | "waited"; kind: "machine" | "install" | "work" | "other"; machine?: string; detail?: string; change?: string }
export type Side = { label: string; status: "passed" | "failed" | "timed out" | "not measured"; total?: number; link?: string; setup?: string; base?: string; rows?: Row[]; changes?: { label: string; total: number; status: string }[] }
type Left = { side: "github" | "effectCi"; reason: string }
export type Result = {
  format: number; sample: boolean; note?: string; example: string; step: string; change: string; source: string; date: string
  versions: { effectCi: string; githubRunner: string }
  runs: { count: number; shown: { github: string; effectCi: string }; skipped?: Left[]; repeats?: Left[] }
  sides: { github: Side; effectCi: Side }
}
export const preview = process.env.DOCS_PREVIEW === "1"

// The tabs: one pull request, from open to merged.
export const steps = [
  { id: "open", label: "Open a PR" },
  { id: "affects-something", label: "Commit that affects something" },
  { id: "affects-nothing", label: "Commit that affects nothing" },
  { id: "merge-squash", label: "Merge" },
]

const files = import.meta.glob<Result>("../../data/race/*/*.json", { eager: true, import: "default" })
for (const [path, result] of Object.entries(files)) {
  const name = path.replace("../../", "src/")
  if (result.format !== 1) throw new Error(`${name}: format ${result.format}, this page reads format 1`)
  if (result.sample && !preview) throw new Error(`${name} is a sample, not a measured run: it can't be published. DOCS_PREVIEW=1 builds a draft with it`)
}

/** An example's races, by step. In a preview a step without a file says so; else it is left out. */
export const races = (example: string) => steps.map(step => ({ ...step,
  result: files[`../../data/race/${example}/${step.id}.json`] }))
  .filter(step => step.result || preview)

/** A side's bars: one per job or check (or per change, if a file has several). */
export const lanes = (side: Side) => {
  const bars = new Map<string, { name: string; result?: string; rows: Row[] }>()
  for (const row of side.rows ?? []) {
    // What the host does around the checks shares one lane.
    const key = row.change ?? (["", "Then"].includes(row.group) && side.label === "ci.ts" ? "host" : row.group)
    const change = side.changes?.find(change => change.label === row.change)
    const bar = bars.get(key) ?? { name: key || "run", ...(change ? { result: `${change.status} ${change.total.toFixed(1)} s` } : {}), rows: [] }
    bar.rows.push(row)
    bars.set(key, bar)
  }
  return [...bars.values()]
}

/** What a side is doing, as one line that changes with the clock: the row that started last. */
export const doing = (side: Side) => {
  const rows = side.rows ?? [], times = [...new Set(rows.flatMap(row => [row.start, row.end]))].sort((a, b) => a - b)
  const said: { text: string; from: number; to: number }[] = []
  for (const [i, from] of times.slice(0, -1).entries()) {
    const row = rows.filter(row => row.start <= from && row.end > from).sort((a, b) => b.start - a.start)[0]
    if (!row) continue
    const where = row.change ?? row.group, text = `${where && where !== row.name ? `${where}: ` : ""}${row.how === "waited" ? `waits (${row.detail ?? row.name})` : row.name}`
    if (said.at(-1)?.text === text) said.at(-1)!.to = times[i + 1]!
    else said.push({ text, from, to: times[i + 1]! })
  }
  return said
}
