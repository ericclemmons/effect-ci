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
/** A claim that still waits for its proof: no build may go live with it. A check of the published
 * version (the tests, a pull request) says so with DOCS_UNCONFIRMED=1. */
export const unconfirmed = (waits: string) => {
  if (!preview && process.env.DOCS_UNCONFIRMED !== "1") throw new Error(`The homepage can't be published: ${waits}`)
}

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

/** The named parts of a run, one after the other: the look and names of the December 9 replay. */
export const phases = { push: "Push", wait: "Start", setup: "Set up", install: "Install", checks: "Checks", wrapup: "Report" } as const
export type Phase = { key: keyof typeof phases; start: number; end: number; note: string }
type Part = ReturnType<typeof story>["github"]["parts"][number]
/** A side's pills. A run is as long as the check that finishes last, so its pills are that check's.
 *  Each lasts until the next begins, so no moment is without a name. */
export const phasesOf = (side: "github" | "effectCi", parts: Part[]): Phase[] => parts.flatMap(part => {
  const checks = part.rows.filter(row => !row.around), last = checks.reduce((a, b) => b.end > a.end ? b : a).group
  const names = part.checks.join(", ")
  if (checks.every(row => row.how === "reused")) return [{ key: "checks", start: part.from, end: part.to,
    note: `⚡ ${names}: ${checks[0]!.detail?.startsWith("same code") ? "same code as on feature" : "inputs unchanged"}` }] satisfies Phase[]
  const keyOf = (row: Part["rows"][number]): [Phase["key"], string] =>
    side === "github"
      ? row.how === "waited" ? ["wait", "waits for a runner"]
        : row.kind === "work" ? ["checks", names]
        : /^Post |^Complete job/.test(row.name) ? ["wrapup", "cleans up the runner"]
        : row.kind === "install" ? ["install", "tools and packages"] : ["setup", "boots the runner, checks out the code"]
      : /^Takes in the push/.test(row.name) ? ["push", "to your host"]
        : row.kind === "work" ? ["checks", names]
        : row.kind === "machine" ? ["setup", "Container, code and packages, from the project's image"]
        : row.group === "Then" ? ["wrapup", "saves the results"] : ["wait", "hands out the checks, compares what they read"]
  const own = part.rows.filter(row => row.around || row.group === last).sort((a, b) => a.start - b.start || a.end - b.end)
  // Until GitHub has created the run's jobs, nothing waits for a runner yet: that time has its own pill.
  const found: Phase[] = side === "github" ? [{ key: "push", start: part.from, end: own[0]!.start, note: "GitHub creates the run" }] : []
  for (const row of own) {
    const [key, note] = keyOf(row), before = found.at(-1)
    if (before?.key === key) { before.end = Math.max(before.end, row.end); continue }
    const start = before?.end ?? part.from
    if (row.end > start) found.push({ key, start, end: row.end, note })
  }
  found.at(-1)!.end = part.to
  return found
})

const sum = (key: "github" | "effectCi", of: (side: Side) => number | undefined) =>
  Object.values(files).filter(({ sample }) => !sample).reduce((total, { sides }) => total + (of(sides[key]) ?? NaN), 0)
/** The hero's two numbers, over every measured step: how many times faster the checks are done,
 *  rounded down, and our share of the machines' time (both sides' machines have 4 vCPU). */
export const claim = () => {
  const faster = Math.floor(sum("github", side => side.total) / sum("effectCi", side => side.total))
  const share = sum("effectCi", side => side.machineSeconds) / sum("github", side => side.machineSeconds)
  if (!(faster >= 2) || !Number.isFinite(share)) throw new Error("The race files don't give the hero its two numbers")
  const word = ([["¼", 1 / 4], ["⅓", 1 / 3], ["½", 1 / 2]] as const).find(([, part]) => Math.abs(share - part) < 0.01)?.[0]
  return { faster, compute: word ?? `${Math.round(share * 100)}%` }
}
