// The race's data: one measured file per example and step, written by the measuring script
// (src/data/race/<example>/<step>.json). Nothing here is typed by hand or guessed: a missing
// file is a missing race. Samples only show the shape, so no build that could be published
// takes them: only DOCS_PREVIEW=1 lets them through.
export type Row = { name: string; group: string; start: number; end: number; status: string; how: "ran" | "reused" | "waited"; kind: "machine" | "install" | "work" | "other"; machine?: string; detail?: string; change?: string }
export type Side = { label: string; status: "passed" | "failed" | "timed out" | "not measured"; total?: number; link?: string; setup?: string; base?: string; machineSeconds?: number; machineHow?: string; rows?: Row[]; changes?: { label: string; total: number; status: string }[] }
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

/** Every example with a race. */
export const examples = [...new Set(Object.values(files).map(({ example }) => example))].sort()

/** An example's races, by step. In a preview a step without a file says so; else it is left out. */
export const races = (example: string) => steps.map(step => ({ ...step,
  result: files[`../../data/race/${example}/${step.id}.json`] }))
  .filter(step => step.result || preview)

/** One pull request on one clock: each side takes its steps one after the other, so it types
 *  its next command when its own checks are done. Times are the files' seconds. */
export const story = (example: string) => {
  const shown = races(example).flatMap(({ id, result }) => result?.sides.github.total && result.sides.effectCi.total ? [{ id, result }] : [])
  const side = (key: "github" | "effectCi") => {
    let at = 0
    const parts = shown.map(({ id, result }) => {
      const { rows = [], total = 0, link } = result.sides[key], from = at
      at += total
      const around = (row: Row) => key === "effectCi" && ["", "Then"].includes(row.group)
      const checks = [...new Set(rows.filter(row => !around(row)).map(row => row.group))].sort()
      return { id, from, to: at, total, link, checks, rows: rows.filter(row => row.end > row.start)
        .map(row => ({ ...row, start: from + row.start, end: from + row.end, around: around(row) })) }
    })
    return { parts, total: at }
  }
  return { results: shown.map(({ result }) => result), github: side("github"), effectCi: side("effectCi") }
}

/** How much less our side took over every measured step, in whole percent: checks' time, and
 *  the machines' (`machineSeconds`, left out until every step of both sides has it). */
export const less = () => {
  const all = Object.values(files).filter(({ sample }) => !sample).map(({ sides }) => sides)
  const percent = (of: (side: Side) => number | undefined) => {
    const sum = (key: "github" | "effectCi") => all.reduce((total, sides) => total + (of(sides[key]) ?? NaN), 0)
    const less = Math.round((1 - sum("effectCi") / sum("github")) * 100)
    return Number.isFinite(less) ? less : undefined
  }
  return { time: percent(side => side.total), machine: percent(side => side.machineSeconds), examples: new Set(Object.values(files).map(({ example }) => example)).size }
}
